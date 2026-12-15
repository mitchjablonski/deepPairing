import { nanoid } from "nanoid";
import { withPresentUrls } from "../../companion-url.js";
import { preflightArtifact } from "../artifact-preflight.js";
import { validatePresentOptionsInput } from "../validate-tool-input.js";
import { maybeEmitTaskHandle } from "../tasks-probe.js";
import { persistPreflightTrace, formatPreflightTraceSummary, notifyResourcesListChanged, hashPresentArgs, buildDedupResponse, formatStyleWarnings } from "../tool-helpers.js";
import type { ToolContext, ToolResult } from "./types.js";
import type { Artifact, BriefRef, ProposalSnapshot } from "@deeppairing/shared";
import { wireForm } from "../proposal-resolution.js";
import { admitBlockedProposal, admittedResult, beginStanceOperation } from "../stance-admission.js";
import { formatBriefNotes, hasRawBriefRef, normalizeNewBriefRef, savedBriefAdvisory, type BriefRefNormalization } from "../brief-ref.js";
import type { CreateArtifactParams, RecordDecisionParams } from "../../store/store-interface.js";

type PresentOptionsContext = Pick<ToolContext, "store" | "port" | "broadcast" | "helpers"> & {
  server?: ToolContext["server"];
};

/** The daemon's standalone persistence path owns both linked writes. */
export interface StandaloneOptionsWrite {
  artifactId: string;
  decisionId: string;
  persist(artifact: CreateArtifactParams, decision: RecordDecisionParams): { artifact: Artifact } | { replay: ToolResult };
}

/** #572 — this session's artifacts, or null when they can't be read. */
async function readArtifacts(ctx: PresentOptionsContext): Promise<Artifact[] | null> {
  try { return await ctx.store.getArtifacts(); } catch { return null; }
}

/** Append a suffix to a tool result's first text block. */
function withSuffix(result: ToolResult, suffix: string): ToolResult {
  if (!suffix) return result;
  const [first, ...rest] = result.content;
  return { ...result, content: [{ type: "text", text: `${first!.text}${suffix}` }, ...rest] };
}

/** #572 — normalize a new ref once. A call without one reads nothing extra. */
async function normalizeBrief(ctx: PresentOptionsContext, args: unknown): Promise<BriefRefNormalization> {
  if (!hasRawBriefRef(args)) return { notes: [] };
  return normalizeNewBriefRef((args as { briefRef: unknown }).briefRef, await readArtifacts(ctx), ctx.store.getSessionId());
}

/** #572 — the CURRENT advisory for a replayed/deduplicated card, from its saved
 *  pin. Replay and dedup key on the raw args, so a call without a ref matches
 *  only a card saved without one: nothing to say, nothing extra read. */
async function savedAdvisoryFor(ctx: PresentOptionsContext, artifactId: string, args: unknown): Promise<string> {
  if (!hasRawBriefRef(args)) return "";
  const arts = await readArtifacts(ctx);
  if (!arts) return "";
  return savedBriefAdvisory(arts.find((a) => a.id === artifactId), args, arts);
}

/**
 * #620 Phase 1 (terminal-first) — every present_options success names BOTH
 * places the human can answer: the companion, and `deeppairing decide` in
 * their own terminal. Before this the reply only named the companion, so a
 * terminal-first user never learned the CLI path from the agent. The command
 * is for the human: `decide`'s own refusal (CLAUDECODE / CI / no TTY) does not
 * cover every harness, so the line tells the agent never to run it. It reads
 * local discovery, so it runs from the project's directory. Leading space:
 * callers append it.
 */
export function decisionChannelsLine(port: number | string, decisionId?: string): string {
  const decide = decisionId ? `npx -y deeppairing decide ${decisionId}` : "npx -y deeppairing decide";
  return ` They can select at localhost:${port}, or run \`${decide}\` in their own terminal from this project's directory. Tell them both options; never run decide for them.`;
}

export async function handlePresentOptions(ctx: PresentOptionsContext, args: any, standalone?: StandaloneOptionsWrite): Promise<ToolResult> {
  const validated = validatePresentOptionsInput(args);
  if (!validated.ok) return validated.error;
  // #470 (§6 step 0) — replay a committed admitted operation first.
  const op = await beginStanceOperation(ctx, "present_options", args);
  if (op.refusal) return op.refusal;
  // #572 — a replay serves the SAVED result: no re-normalization; any brief
  // line is a current advisory derived from the saved card's pin.
  if (op.replay) {
    const replayId = String(op.replay.artifactId);
    return withPresentUrls(
      withSuffix(admittedResult(op.replay), await savedAdvisoryFor(ctx, replayId, args)),
      ctx.store.getLivePort?.() ?? ctx.port,
      ctx.store.getSessionId?.(),
      replayId,
    );
  }
  const { context, options: validatedOptions, stakes } = validated.data;
  // M1.1 — the short fork-naming title (already trimmed/capped by the input
  // schema). When present it becomes the artifact/session title, the card
  // header, and the whole-card-reject ledger key; `context` keeps the full
  // background. Absent → everything falls back to context exactly as before.
  const title = validated.data.title;
  const artifactTitle = title ?? context;
  // DV1 — stamp stable option-scoped ids on any per-option visuals the agent
  // sent id-less, so the stored content AND the broadcast event carry the same
  // canonical shape (and future comment threads anchor consistently). Mirrors
  // coerceOption's fallback so a write and a later coerced read agree.
  const proposedOptions = validatedOptions.map(({ visuals, ...option }) =>
    visuals
      ? { ...option, visuals: visuals.map((v, i) => ({ ...v, id: v.id ?? `${option.id}_visual_${i}` })) }
      : option,
  );
  const pre = (await preflightArtifact(ctx, "present_options", "decision", artifactTitle, validated.data, {
    deferRecord: true,
    ...(standalone ? { standalone: true } : {}),
  }))!;
  if (!pre.ok) {
    // #470 — the decision exactly as it would be persisted, minus the
    // server-minted decisionId (the daemon mints it at admission).
    // #572 slice A — normalize the brief ref ONCE, for this proposed write;
    // the pin (or its absence) is part of the snapshot and its digest.
    const brief = await normalizeBrief(ctx, args);
    const snapshotWith = (briefRef: BriefRef | undefined) => wireForm({
      kind: "create", type: "decision", title: artifactTitle,
      content: { context, ...(title ? { title } : {}), options: proposedOptions, stakes },
      relatedArtifactIds: args?.relatedFindings, feature: args?.feature,
      ...(briefRef ? { briefRef } : {}),
    }) as ProposalSnapshot;
    const outcome = await admitBlockedProposal(ctx, {
      toolName: "present_options",
      handle: op.handle,
      pre,
      resolved: { snapshot: snapshotWith(brief.ref), preconditions: [] },
      regate: (exclude) => preflightArtifact(ctx, "present_options", "decision", artifactTitle, validated.data, {
        deferRecord: true,
        excludeStances: exclude,
        ...(standalone ? { standalone: true } : {}),
      }),
      // The claim reuses the pin the human allowed, not this call's lookup.
      rebindFrozenBriefRef: (frozen) => ({ snapshot: snapshotWith(frozen), preconditions: [] }),
    });
    if ("response" in outcome) return outcome.response;
    // #499 review — the admitted path says what the normal path says.
    const arts = await ctx.store.getArtifacts();
    const admitted = arts.find((a) => a.id === String(outcome.admitted.artifactId));
    notifyResourcesListChanged(ctx.server);
    if (admitted && ctx.server) await maybeEmitTaskHandle(ctx.server, admitted, ctx.store);
    // A fresh admission of THIS call's own normalization reports its write
    // notes; a replay, or a claim made with the frozen pin, reports a current
    // advisory from what was actually saved.
    const briefLine = outcome.admitted.status === "admitted" && !outcome.rebound
      ? formatBriefNotes(brief)
      : savedBriefAdvisory(admitted, args, arts);
    const reviewPort = ctx.store.getLivePort?.() ?? ctx.port;
    const admittedId = String(outcome.admitted.artifactId);
    return withPresentUrls(
      admittedResult(outcome.admitted, `${decisionChannelsLine(reviewPort, typeof outcome.admitted.decisionId === "string" ? outcome.admitted.decisionId : undefined)}${briefLine}`),
      reviewPort,
      ctx.store.getSessionId?.(),
      admittedId,
    );
  }

  // N2 (#226) — short-window de-dup: an identical present_options still in
  // draft returns the existing decision artifact instead of minting a twin.
  // F4 — surface the existing artifact's decisionId (from its stored content)
  // alongside the artifactId so the agent can resolve the dedup'd decision too.
  const dedup = await ctx.helpers.beginPresentIdempotency("present_options", hashPresentArgs(args));
  if (dedup.duplicate) {
    const dupArt = (await ctx.store.getArtifacts()).find((a) => a.id === dedup.duplicate!.artifactId);
    const dupDecisionId = (dupArt?.content as { decisionId?: unknown } | undefined)?.decisionId;
    // #572 — dedup serves the saved card: a current advisory from its pin.
    const advisory = await savedAdvisoryFor(ctx, dedup.duplicate.artifactId, args);
    const dupPort = ctx.store.getLivePort?.() ?? ctx.port;
    const response = buildDedupResponse(
      dedup.duplicate,
      dupPort,
      typeof dupDecisionId === "string" ? { decisionId: dupDecisionId } : undefined,
    );
    return withPresentUrls(withSuffix(response, advisory), dupPort, ctx.store.getSessionId?.(), dedup.duplicate.artifactId);
  }

  // #572 slice A — normalize the brief ref ONCE, for this write.
  const brief = await normalizeBrief(ctx, args);
  const id = standalone?.artifactId ?? `art_${nanoid(10)}`;
  const decisionId = standalone?.decisionId ?? `dec_${nanoid(10)}`;
  // M1.1 — spread title only when present so an absent-title artifact's content
  // is byte-identical to today (no `title: undefined` key on disk).
  const content = { context, ...(title ? { title } : {}), options: proposedOptions, decisionId, stakes };
  // #160 — decisions were a scanner GAP: option descriptions/pros/cons quote
  // sample configs ("with key sk-…") exactly like findings evidence does.
  // #162 — the scan runs INSIDE createArtifact now (parity with addComment);
  // matches PERSIST (labels+location only — never the value) and we read them
  // back for the broadcast below.
  let artifact: Awaited<ReturnType<typeof ctx.store.createArtifact>>;
  const decision: RecordDecisionParams = {
    decisionId, artifactId: id, context,
    ...(title ? { title } : {}),
    options: proposedOptions, stakes,
  };
  try {
    const input: CreateArtifactParams = {
      id,
      type: "decision",
      title: artifactTitle,
      content,
      relatedArtifactIds: args?.relatedFindings,
      feature: args?.feature,
      // #533 — the presenting agent's label (check_feedback ownership filter).
      presentedBy: typeof args?.presentedBy === "string" ? args.presentedBy : undefined,
      ...(brief.ref ? { briefRef: brief.ref } : {}),
    };
    if (standalone) {
      const write = standalone.persist(input, decision);
      if ("replay" in write) return write.replay;
      artifact = write.artifact;
    } else {
      artifact = await ctx.store.createArtifact(input);
    }
  } catch (e) {
    dedup.abort?.();
    throw e;
  }
  dedup.commit?.(id);
  const secretMatches = artifact.secretWarnings ?? [];
  // Y1' — record the preflight trace alongside the artifact.
  await persistPreflightTrace(ctx.store, ctx.broadcast, artifact, "present_options", pre.trace);
  if (!standalone) await ctx.store.recordDecisionRequest(decision);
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
  if (ctx.server) await maybeEmitTaskHandle(ctx.server, artifact, ctx.store);
  ctx.broadcast({
    type: "decision_request",
    decisionId,
    artifactId: id,
    context,
    ...(title ? { title } : {}),
    // DV1 — broadcast the validated+id-stamped options (was args?.options, the
    // raw pre-validation input). This makes the live event match the stored
    // artifact content and carries per-option visuals to the live DecisionCard.
    options: proposedOptions,
    stakes,
  });

  // Decisions with multiple options are best reviewed in the companion UI;
  // the option comparison surface is much richer than a terminal form.
  //
  // N2 (#226 scope 3) — surface the ARTIFACT id (art_) alongside the decision
  // id (dec_). Every other present_* tool returns art_; present_options used to
  // return ONLY dec_, so an agent scraping its own reply to withdraw/revise the
  // decision had no id to pass (withdraw_artifact/revise_artifact take art_).
  // dec_ stays too — the decision-resolve flow keys on it — and it's mirrored
  // in structuredContent so strict clients don't prose-parse.
  //
  // P3 — finish M1.1's HALF-landing. The success text echoed the whole
  // `context` paragraph as the decision's name (`args?.context` — the raw
  // pre-validation arg at that), so the agent's transcript carried a paragraph
  // where the card, the session heading and the ledger all show the short
  // fork-naming title. Use the SAME label the artifact stores (`artifactTitle`
  // = title ?? context): byte-identical for a title-less call, short and
  // quotable when a title exists.
  const passiveFeedback = await ctx.helpers.getPassiveFeedback();
  const reviewPort = ctx.store.getLivePort?.() ?? ctx.port;
  return withPresentUrls({
    content: [{ type: "text", text: `Decision "${artifactTitle}" presented to human (${decisionId}, artifact ${id}). ${decisionChannelsLine(reviewPort, decisionId).trimStart()} Call check_feedback for their choice.${formatBriefNotes(brief)}${formatPreflightTraceSummary(pre.trace)}${formatStyleWarnings(artifact.type, artifact.content)}${passiveFeedback}` }],
    structuredContent: { artifactId: id, decisionId },
  }, reviewPort, ctx.store.getSessionId?.(), id);
}
