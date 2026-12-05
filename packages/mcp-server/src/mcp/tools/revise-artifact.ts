import { nanoid } from "nanoid";
import { safeLintPage, formatPageLintWarnings } from "../page-lint.js";
import { retirementFailure } from "../../store/retirement.js";
import { ParentSupersededError } from "../../store/file-store.js";
import { readFileWatch } from "@deeppairing/shared";
import type { DecisionOption, PreflightTrace } from "@deeppairing/shared";
import type { CreateArtifactParams } from "../../store/store-interface.js";
import type { ToolContext, ToolResult } from "./types.js";
import { buildPreflightTrace, notifyResourcesListChanged, formatStyleWarnings, persistPreflightTrace } from "../tool-helpers.js";
import { preflightArtifact } from "../artifact-preflight.js";
import { maybeUpdateTaskStatus } from "../tasks-probe.js";
import { attachSkeletonSnapshot } from "../skeleton-snapshot.js";
import { writeReshapeScope } from "../skeleton-reshape.js";
import { carriedBriefRef, deriveReviseContent, finalizeReviseContent, reviseSnapshot, reviseTargetPrecondition } from "../proposal-resolution.js";
import { admitBlockedProposal, admittedResult, beginStanceOperation } from "../stance-admission.js";
import { reviseDebriefPin, carryDebriefClaims, debriefReviseNotes, type DebriefPinRevision } from "../requirement-claims.js";
import {
  validatePresentFindingsInput,
  validatePresentSpecInput,
  validatePresentPlanInput,
  validatePresentOptionsInput,
  validatePresentCodeChangeInput,
  validatePresentChangesetInput,
  validatePresentDebriefInput,
  validatePresentExplainerInput,
  validateRevisePageInput,
  validateLogReasoningInput,
} from "../validate-tool-input.js";

/**
 * F3 — supersede routes the new content through the SAME strict validator the
 * original present_* tool uses, keyed on the artifact type (a revision must not
 * be able to persist a shape present_* would have rejected).
 */
type SupersedeValidator = (args: any) => { ok: true; data: unknown } | { ok: false; error: ToolResult };
const SUPERSEDE_VALIDATORS: Record<string, SupersedeValidator> = {
  research: validatePresentFindingsInput,
  spec: validatePresentSpecInput,
  plan: validatePresentPlanInput,
  decision: validatePresentOptionsInput,
  code_change: validatePresentCodeChangeInput,
  // #171 — without this entry the lookup returned undefined and a malformed
  // changeset (e.g. files: "nope") superseded straight to disk as a silently
  // empty v2 with no error for the agent to self-correct from.
  changeset: validatePresentChangesetInput,
  // #190 — a revised debrief must pass the same strict validator as
  // present_debrief (summary required, echo guard, optional-tolerant rest).
  debrief: validatePresentDebriefInput,
  // #190 A2 — a revised explainer must pass the same strict validator as
  // present_explainer (title + overview + non-empty sections, echo guard).
  explainer: validatePresentExplainerInput,
  // #680 — a revised page carries the new version as inline html (the strict
  // stored shape; `path` re-reads are the file-watch slice).
  page: validateRevisePageInput,
  reasoning: validateLogReasoningInput,
};

type StandalonePageReviseContext = Pick<ToolContext, "store" | "broadcast"> & {
  helpers: Pick<ToolContext["helpers"], "preflightRejectedApproaches">;
  standalonePage: {
    artifactId: string;
    persist: (input: CreateArtifactParams, trace: PreflightTrace) => ToolResult;
  };
};

export function revisionNote(artifactId: string, reason: string): string {
  return `Superseded by ${artifactId}: ${reason}`;
}

/** #680 slice 3 (review P2-2) — the CAS refusal, from the in-process store
 *  (ParentSupersededError) or the daemon (HTTP 409 `parent_superseded`). */
function parentSupersededInfo(err: unknown): { successorId?: string; successorVersion?: number; successorFromFile: boolean } | null {
  if (err instanceof ParentSupersededError) return { successorId: err.successorId, successorVersion: err.successorVersion, successorFromFile: err.successorFromFile };
  const e = err as { code?: unknown; body?: unknown } | null;
  if (e?.code !== "parent_superseded") return null;
  const b = (e.body && typeof e.body === "object" ? e.body : {}) as Record<string, unknown>;
  return {
    ...(typeof b.successorId === "string" ? { successorId: b.successorId } : {}),
    ...(typeof b.successorVersion === "number" ? { successorVersion: b.successorVersion } : {}),
    successorFromFile: b.successorFromFile === true,
  };
}

function pageChangedUnderYou(artifactId: string, successorId: string | undefined, successorVersion: number | undefined, fromFile: boolean): ToolResult {
  const winner = successorId ? `${successorId}${successorVersion ? ` (v${successorVersion})` : ""}` : "a newer version";
  const how = fromFile ? `the page file watch auto-recorded ${winner} from the page's source file` : `${winner} was recorded first`;
  return {
    content: [{ type: "text", text: `revise_artifact: ${artifactId} changed under you — ${how}. Nothing was created. Revise from ${successorId ?? "the newest version"} instead (and for a file-backed page, either edit the file OR call revise_artifact, not both).` }],
    isError: true,
  };
}

/** B3 — revise_artifact, extracted verbatim from the server.ts switch. */
export async function handleReviseArtifact(ctx: ToolContext | StandalonePageReviseContext, args: any): Promise<ToolResult> {
  const { store, broadcast } = ctx;
  const mcp = "server" in ctx ? ctx : undefined;
  const server = mcp?.server ?? null;
  const standalone = "standalonePage" in ctx ? ctx.standalonePage : undefined;

  const artifactId = String(args?.artifactId ?? "").trim();
  const mode = args?.mode as "supersede" | "retract" | "obsolete" | undefined;
  const reason = String(args?.reason ?? "").trim();
  if (!artifactId || !reason || (mode !== "supersede" && mode !== "retract" && mode !== "obsolete")) {
    return {
      content: [{ type: "text", text: "revise_artifact requires artifactId, mode ('supersede' | 'retract' | 'obsolete'), and reason." }],
      isError: true,
    };
  }

  if (mode === "supersede") {
    const suppliedContent = (args?.content && typeof args.content === "object" && !Array.isArray(args.content))
      ? args.content as Record<string, unknown>
      : null;
    if (!suppliedContent) {
      return {
        content: [{ type: "text", text: "revise_artifact with mode='supersede' requires a `content` object (same shape the original present_* tool accepts)." }],
        isError: true,
      };
    }
    // #470 (§6 step 0) — BEFORE the closed-parent check: a half-finished
    // admitted revision has often already superseded its parent, and that
    // check would wrongly refuse the retry. A replay finishes it instead.
    const op = mcp && await beginStanceOperation(mcp, "revise_artifact", args);
    if (op?.refusal) return op.refusal;
    if (op?.replay) {
      if (typeof op.replay.parentId === "string") await maybeUpdateTaskStatus(server, op.replay.parentId, store);
      return admittedResult(op.replay);
    }
    const all = await store.getArtifacts();
    const old = all.find((a) => a.id === artifactId);
    if (!old || (standalone && old.type !== "page")) {
      return {
        content: [{ type: "text", text: `revise_artifact: no artifact with id ${artifactId}.` }],
        isError: true,
      };
    }
    // F5 — don't supersede a CLOSED artifact. Beyond already-superseded/
    // retracted, resurrecting a 'rejected' or 'obsolete' artifact into a
    // fresh v(N+1) draft re-opens work the human deliberately closed (and
    // re-queues a pending review). Only live artifacts can be revised.
    if (["superseded", "retracted", "rejected", "obsolete"].includes(old.status)) {
      // #680 slice 3 — a page the file watch already moved on from.
      const fileSuccessor = old.status === "superseded" ? all.find((a) => a.parentId === old.id) : undefined;
      if (fileSuccessor && readFileWatch(fileSuccessor.fileWatch).recorded?.fromArtifactId === old.id) return pageChangedUnderYou(artifactId, fileSuccessor.id, fileSuccessor.version, true);
      return {
        content: [{ type: "text", text: `revise_artifact: ${artifactId} is ${old.status} — a closed artifact can't be superseded. Present a new artifact instead.` }],
        isError: true,
      };
    }

    // #572 B1 — a debrief's pin and claims revise as an ATOMIC pair, decided
    // here before anything is written: reserved/server-set keys in content
    // reject; an explicit pin must be admissible (a dropped pin rejects the
    // revision rather than carrying old claims under no pin), null/remove is
    // unsupported, and a CHANGED pin needs supplied replacement claims ([] ok).
    let debriefPin: DebriefPinRevision | undefined;
    if (old.type === "debrief") {
      const pinRevision = reviseDebriefPin(old, args, suppliedContent, all);
      if ("error" in pinRevision) return { content: [{ type: "text", text: pinRevision.error }], isError: true };
      debriefPin = pinRevision;
    }

    // An external changeset stays somebody else's PR when it is revised. The
    // revise contract asks for replacement content, so callers commonly omit
    // the review-only metadata. Preserve that identity and its display
    // provenance, but NEVER inherit headSha: changing the content means the
    // old reviewed commit no longer describes v2. A caller that fetched and
    // presented a fresh immutable diff may supply a new source explicitly.
    // (#470 — shared with the stance-exception snapshot: deriveReviseContent.)
    const content = deriveReviseContent(old, suppliedContent);
    // Parity PR 4 — the target's status BEFORE this revise touches anything.
    const oldStatusAtRevise = old.status;

    // F3 — route the new content through the SAME strict validator the
    // original present_* tool uses, keyed on the artifact type. Pre-this,
    // supersede only checked `typeof content === "object"`, so a revision
    // could persist a malformed shape that present_* would have rejected
    // (defeating the "bad shape never lands on disk" invariant). The
    // validators read fields off one args object, so merge in the title.
    const supersedeValidator = SUPERSEDE_VALIDATORS[old.type];
    let validatedContent: unknown;
    if (supersedeValidator) {
      const v = supersedeValidator({ title: args?.title ?? old.title, ...(content as Record<string, unknown>) });
      if (!v.ok) return v.error;
      validatedContent = v.data;
    }
    // #589 — for a spec, the validator above also refuses duplicate, blank,
    // oversized or ambiguous ids and dangling task links, BEFORE preflight,
    // the admission snapshot and create, so the ordinary and stance-admitted
    // branches see the same verdict. A replay (op.replay, above) writes
    // nothing new: it returns an operation an earlier, validated call made.
    // A revision must be valid as written even when v1 holds a legacy id;
    // unchanged valid ids keep their threads.
    // A replacement proposes new work just like its original presentation.
    // Refuse before creating v2 or changing v1 so a blocked revision is atomic.
    const pre = await preflightArtifact(ctx, "revise_artifact", old.type, String(args?.title ?? old.title), content, {
      deferRecord: !standalone,
      ...(standalone ? { standalone: true } : {}),
    });
    if (pre && !pre.ok) {
      if (!mcp || !op) return pre.response;
      // #470 — the revision exactly as it would be persisted (inherited title,
      // provenance, stakes, refs, feature, parentId/version), bound to the
      // target's current state. An allowance never carries along the lineage:
      // a revision that still matches needs its own.
      const snapshot = reviseSnapshot(old, String(args?.title ?? old.title), reason, finalizeReviseContent(old, structuredClone(content)));
      const outcome = await admitBlockedProposal(mcp, {
        toolName: "revise_artifact",
        handle: op.handle,
        pre,
        resolved: { snapshot, preconditions: [reviseTargetPrecondition(old)] },
        regate: (exclude) => preflightArtifact(ctx, "revise_artifact", old.type, String(args?.title ?? old.title), content, { deferRecord: true, excludeStances: exclude }),
      });
      if ("response" in outcome) return outcome.response;
      // Parity PR 4 (#610 M1) — the allowed revision pauses fills the same way.
      if (old.type === "plan" && typeof outcome.admitted.artifactId === "string" && outcome.admitted.status === "admitted") {
        writeReshapeScope({ sessionId: store.getSessionId(), oldPlan: { id: old.id, status: oldStatusAtRevise, content: old.content }, newId: outcome.admitted.artifactId, newTitle: String(args?.title ?? old.title), newContent: content });
      }
      await maybeUpdateTaskStatus(server, old.id, store);
      notifyResourcesListChanged(server);
      // #607 review M2 — the admission snapshot is digest-bound, so it never
      // carries file text read from disk (that could differ at claim time). Its
      // content was stripped of any agent-supplied skeleton metadata by
      // deriveReviseContent; a skeleton plan admitted this way shows no code
      // view until its next ordinary revise.
      const skelNote = old.type === "plan" && Array.isArray(content.steps) && (content.steps as Array<{ skelId?: unknown }>).some((st) => typeof st?.skelId === "string" && st.skelId)
        ? " The skeleton code view is not re-read on an allowed revision; revise again to refresh it."
        : "";
      return admittedResult(outcome.admitted, ` Superseded ${artifactId} (v${old.version + 1} is the draft awaiting review). Any comments the human left on ${artifactId} that you haven't read yet will arrive on your next check_feedback.${skelNote}`);
    }
    // #171 — reviewState is HUMAN-driven review PROGRESS, never agent input. A
    // v2 changeset must start with FRESH review state: carrying an echoed
    // reviewState/reviewReasons forward would stamp stale ✓ marks and old human
    // objections onto files whose diff just changed. The handler persists the
    // RAW `content` (not the validator's stripped `data`), so drop both here.
    // (present_changeset already ignores them on the create path.)
    // A superseded decision inherits the old stakes when none are given.
    // (#470 — shared with the stance-exception snapshot: finalizeReviseContent.)
    finalizeReviseContent(old, content);
    // Skeleton plans, parity PR 2 — a revised skeleton plan gets a FRESH code
    // snapshot from disk (the agent's echoed snapshot visuals are dropped and
    // re-read). Ids are per path, so line threads carry onto v2. Applied after
    // the gate: the preflight judged the agent's content, not file text.
    const skeletonSnap = old.type === "plan" ? attachSkeletonSnapshot(content) : { content, note: "" };
    // STYLE lints the agent's prose (deriveReviseContent already stripped any
    // echoed snapshot visuals), never the server-authored snapshot captions.
    const styleContent = content;

    const title = String(args?.title ?? old.title);
    const newId = standalone?.artifactId ?? `art_${nanoid(10)}`;
    // #572 B1 — omitted claims carry the predecessor's exact list and origin;
    // supplied claims (the validated list) replace them whole with this
    // revision as their origin. Resolved from the `old` read above, never
    // from a later lookup. (A debrief revision never reaches the stance-
    // admission branch: debrief preflight is advisory-only, so pre.ok.)
    if (old.type === "debrief") carryDebriefClaims(old, content, newId, debriefPin, validatedContent);
    // F1 — a superseded decision needs a fresh server-minted decisionId
    // baked into content BEFORE persistence. The supersede input shape
    // (present_options) carries none, so without this the new decision had
    // no DecisionRecord and the human's later selection was silently
    // dropped (resolve no-ops → no resolved report, no ledger learning).
    // D7 — ONE typed view replaces the ten (content as any) reads that
    // followed: the validator above just ACCEPTED this shape, so the cast is
    // an honest post-validation narrowing, not a guess.
    const decisionContent =
      old.type === "decision"
        ? (content as { options?: unknown[]; decisionId?: string; stakes?: "low" | "medium" | "high"; context?: string })
        : null;
    if (decisionContent && Array.isArray(decisionContent.options)) {
      decisionContent.decisionId = `dec_${nanoid(10)}`;
    }
    // #158 — the REVISED content is re-scanned for secret shapes: supersede
    // creates a brand-new artifact, so a v2 must not silently drop a v1's
    // persisted secretWarnings (or miss a secret pasted into the revision).
    // #162 — that re-scan now happens INSIDE createArtifact (the store is the
    // authoritative choke point, parity with addComment) — no handler-side
    // scan needed here.
    const createInput: CreateArtifactParams = {
      id: newId,
      // #680 slice 3 (review P2-2) — the supersede compare-and-swap: if the
      // page file watch (or another revise) versioned `old` while this call
      // was in flight, nothing is created and the agent is told to revise the
      // winner instead of minting a second v(N+1) on the same parent.
      requireUnsupersededParent: true,
      type: old.type,
      title,
      content: (standalone ? validatedContent : skeletonSnap.content) as Record<string, unknown>,
      agentReasoning: reason,
      parentId: old.id,
      version: old.version + 1,
      // Bug4 — carry the old version's relatedArtifactIds onto v2 so the
      // reference graph doesn't dangle at the SOURCE when v1 is superseded
      // (belt-and-suspenders with the client-side resolveToLiveId in the flow
      // sidebar). Optional field; only set when the old artifact had refs.
      ...(old.relatedArtifactIds ? { relatedArtifactIds: old.relatedArtifactIds } : {}),
      // #206 (I1) — carry the feature tag onto v2 so a superseded artifact's
      // successor stays in the same feature group by its OWN tag, not only via
      // the parentId chain. The store re-normalizes (idempotent on a slug).
      ...(old.featureId ? { feature: old.featureId } : {}),
      // #533 — the successor keeps its presenter, so a subagent filtering
      // check_feedback by presentedBy still owns the feedback on v2.
      ...(old.presentedBy ? { presentedBy: old.presentedBy } : {}),
      // #572 slice A — a supersede (a decision "tune") CARRIES the exact brief
      // pin: content replacement never erases it, and it is never moved to a
      // newer brief (no implicit latest lookup). Re-briefing = a new card.
      // The admitted path carries the same pin via reviseSnapshot, bound by
      // reviseInheritedHash.
      // #572 B1 — a debrief revision with an explicit, admitted pin saves
      // that pin; otherwise the exact predecessor pin carries as above.
      ...(debriefPin?.ref ? { briefRef: debriefPin.ref } : carriedBriefRef(old) ? { briefRef: carriedBriefRef(old) } : {}),
    };
    let newArtifact: Awaited<ReturnType<typeof store.createArtifact>>;
    try {
      if (standalone) {
        if (!pre?.ok) throw new Error("Standalone page revision is missing its preflight decision.");
        return standalone.persist(createInput, buildPreflightTrace(newId, "revise_artifact", pre.trace));
      }
      newArtifact = await store.createArtifact(createInput);
    } catch (err) {
      const lost = parentSupersededInfo(err);
      if (lost) return pageChangedUnderYou(artifactId, lost.successorId, lost.successorVersion, lost.successorFromFile);
      throw err;
    }
    // Parity PR 4 (#610 review M1) — a reshaped skeleton's fills are PAUSED
    // (enforced by the preflight hook) until the human approves the new version.
    // `old.status` is read before the supersede flips it.
    if (old.type === "plan") {
      writeReshapeScope({ sessionId: store.getSessionId(), oldPlan: { id: old.id, status: oldStatusAtRevise, content: old.content }, newId, newTitle: title, newContent: skeletonSnap.content });
    }
    await store.updateArtifactStatus(old.id, "superseded", "agent_supersede");
    await maybeUpdateTaskStatus(server, old.id, store);

    await store.addComment({
      id: `cmt_${nanoid(10)}`,
      artifactId: old.id,
      content: revisionNote(newId, reason),
      author: "agent",
    });

    if (decisionContent?.options && decisionContent.decisionId) {
      await store.recordDecisionRequest({
        decisionId: decisionContent.decisionId,
        artifactId: newId,
        context: decisionContent.context ?? title,
        // Validated by SUPERSEDE_VALIDATORS (present_options schema) above.
        options: decisionContent.options as DecisionOption[],
        stakes: decisionContent.stakes,
      });
    }
    if (old.type === "plan") {
      await store.recordPlanReview(newId);
    }

    if (pre?.ok) await persistPreflightTrace(store, broadcast, newArtifact, "revise_artifact", pre.trace);
    broadcast({ type: "artifact_created", artifact: newArtifact });
    broadcast({ type: "artifact_updated", artifactId: old.id, status: "superseded" });
    // HH10 — supersede creates a new resource AND retires the old
    // one's content. Both are list-changing events.
    notifyResourcesListChanged(server);

    // #225 (N1) — the supersede-swallow fix. DELIBERATELY no getPassiveFeedback()
    // here (unlike the retract/obsolete path below and every present_* tool). That
    // helper drains ALL unacknowledged human comments session-wide, ACKNOWLEDGES
    // them, and dumps them as bare context-free lines. On a supersede that would
    // SWALLOW the human's still-undrained v1 comments/questions/suggestions — the
    // agent never called check_feedback, so those comments were never delivered
    // with their v1 context, never routed to their proper obligation lane, and
    // never carried onto v2. The comment flipped acknowledged and vanished
    // everywhere (the #225 ship-blocker).
    //
    // CARRY, don't block (the deliberate design asymmetry vs. withdraw_artifact):
    // a supersede is usually the agent legitimately improving the artifact, so
    // refusing it (the way withdraw REFUSES on undrained comments) would fight the
    // review loop. Instead we leave those v1 comments UNACKNOWLEDGED. They survive
    // the supersede and the NEXT check_feedback delivers each one richly through
    // deliverComment (its artsForTargets snapshot still contains the superseded v1,
    // so titles/findings/options resolve and a QUESTION keeps its answer_question
    // obligation, a SUGGESTION keeps its must-respond obligation). The UI already
    // renders them on the v2 view via useChainComments (whole-chain read).
    //
    // So: withdraw BLOCKS (a retraction must never dodge review), supersede CARRIES
    // (a revision must never lose the review it hasn't seen yet). Both protect the
    // same invariant — no human input is ever swallowed — by opposite means.
    // The fix-it path echoes style too. A supersede is the ONE call where the
    // agent is rewriting prose it already wrote, so it is the only place the
    // STYLE block can be acted on immediately rather than "next artifact" —
    // and pre-this it was the one present-shaped path that stayed silent.
    // Parity PR 4 — reshape: superseding a skeleton plan IS a skeleton change.
    const reshapeNote = old.type === "plan" && Array.isArray(content.steps) && (content.steps as Array<{ skelId?: unknown }>).some((st) => typeof st?.skelId === "string" && st.skelId)
      ? `\nSkeleton change: your pair re-reviews the reshaped skeleton on the card. Fills are PAUSED: until they approve ${newId}, the preflight hook asks before any edit to this plan's files. Continue on ${newId} once approved.`
      : "";
    const advisory = pre?.ok && pre.advisory
      ? `\n\n⚠ Recalled stance — advisory, not a block (this revision records external or historical material rather than proposing that approach): ${pre.advisory}`
      : "";
    // #714 gap 6 — a page revision gets the same non-blocking authoring lint
    // as present_page. It runs after the gate and the write: it never refuses.
    const pageWarnings = old.type === "page" ? safeLintPage((newArtifact.content as { html?: unknown }).html) : [];
    return {
      content: [{ type: "text", text: `Superseded ${artifactId} → ${newId} (v${old.version + 1}). Draft is awaiting review. Any comments the human left on ${artifactId} that you haven't read yet will arrive on your next check_feedback (they carry onto v${old.version + 1}).${old.type === "debrief" ? debriefReviseNotes(newArtifact, debriefPin, await store.getArtifacts()) : ""}${formatStyleWarnings(newArtifact.type, styleContent)}${skeletonSnap.note}${reshapeNote}${advisory}${formatPageLintWarnings(pageWarnings)}` }],
      ...(pageWarnings.length > 0 ? { structuredContent: { warnings: pageWarnings } } : {}),
    };
  }

  // mode === "retract" | "obsolete" — both close a still-open artifact
  // with no replacement. retract = "shouldn't have presented it";
  // obsolete = "valid, but overcome by new information / I've moved on".
  if (!mcp) return { content: [{ type: "text", text: "Standalone page revision requires supersede mode." }], isError: true };
  const artifacts = await store.getArtifacts();
  const artifact = artifacts.find((a) => a.id === artifactId);
  if (!artifact) {
    return {
      content: [{ type: "text", text: `revise_artifact: no artifact with id ${artifactId}.` }],
      isError: true,
    };
  }
  // R1 (#279) — THE UN-ARM EXIT, and its exact boundary.
  //
  // The hole: in an external-review session, approving a findings artifact ARMS
  // it — it may be posted to a stranger's repository from then on, by either
  // door, forever. There was no way back. `approved` is terminal for a reason
  // (a human verdict must be sticky; see verdict-guard.ts) and both retract and
  // withdraw refused on it, so "actually, don't send that one" had no
  // expression at all: the human's only options were to leave a live payload
  // armed or to have the agent post something they no longer wanted sent.
  //
  // THE EXIT, kept as narrow as it can be and still be an exit:
  //   • retract ONLY (obsolete stays draft/reviewing-only — "overcome by new
  //     information" is a queue gesture, not a disarm);
  //   • research artifacts ONLY (they are what post; a changeset's approval is
  //     the APPROVE authorization and disarming it is the human's own call in
  //     the UI, not the agent's);
  //   • and ONLY in a session that carries EXTERNAL review intent, i.e. one
  //     where approval means "may leave the machine". In a local session,
  //     approved still means approved and nothing changes.
  // It is not a status-machine change: `agent_retract` is already a non-human
  // reason, so the cross-terminal verdict guard was never going to fire on it,
  // and every other terminal status still refuses.
  if (!store.retireArtifact) return { content: [{ type: "text", text: "revise_artifact: guarded retirement unavailable; nothing changed." }], isError: true };
  const outcome = await store.retireArtifact({ artifactId, expectedVersion: artifact.version, expectedStatus: artifact.status, door: "revise", mode, reason });
  if (outcome.kind !== "committed" && outcome.kind !== "already_retired") return { content: [{ type: "text", text: `revise_artifact: ${retirementFailure(outcome)}` }], isError: true };
  const isDisarm = outcome.disarmed;
  const isObsolete = mode === "obsolete";
  const newStatus = isObsolete ? "obsolete" : "retracted";
  let taskWarning = "";
  try { await maybeUpdateTaskStatus(server, artifactId, store); }
  catch { taskWarning = " Retirement persisted, but the task summary could not be refreshed."; }
  if (outcome.kind === "committed" || outcome.repaired) broadcast({ type: "artifact_updated", artifactId, status: newStatus });
  return {
    content: [{
      type: "text",
      text: `${isObsolete
        ? `Marked ${artifactId} obsolete (overcome by new information) — it's off the human's review queue`
        : isDisarm
          ? `Un-armed ${artifactId}: newly authorized outbound reviews exclude it; an already-sending review cannot be recalled`
          : `Retracted ${artifactId}`}. Call check_feedback for feedback still owed; retirement did not acknowledge or answer it.${outcome.warning ? ` ${outcome.warning}` : ""}${taskWarning}`,
    }],
  };
}
