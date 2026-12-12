import type { Artifact, Comment, Request } from "@deeppairing/shared";
import { suggestionSummary, describeRequestScope, findSpecEdgePath, decodeClaimSectionKey, effectivePageAnchor } from "@deeppairing/shared";
import { originalAnchor, type ReanchoredFrom } from "../../store/comment-reanchor.js";
import { describeSkeletonLine, isSkeletonVisualId } from "../skeleton-line.js";

/**
 * #188 (PAYDOWN) — the per-comment DELIVERY loop of check_feedback, extracted
 * from the ~820-line handler into one pure module. `handleCheckFeedback` used to
 * inline ~8 per-lane branches (suggestion state-machine, del-side removed line,
 * cross-file anchors, questionIndex, requirementId, optionId, sectionId/grain,
 * region, followUp), and spread the structured mirror TWICE (once for the
 * questions path, once for the comments path). This houses each lane ONCE:
 * `deliverComment(c, artsForTargets)` decides the bucket and returns the exact
 * prose line + structured object for both paths.
 *
 * BYTE-PARITY: this is a MOVE, not a rewrite — every prose string and structured
 * shape is verbatim from the pre-refactor handler (pinned by
 * check-feedback-golden-parity.test.ts). Do not reword here.
 */

/**
 * X4 — a HUMAN LABEL for an artifact, for anything the tooling hands the agent
 * to echo back to its pair. The human never sees `art_…` ids (the companion
 * shows titles + types), so wherever the agent might otherwise parrot a raw id,
 * we hand it a label to speak instead — "changeset “Add token caching”",
 * "decision “Cache TTL”", "the plan" — leading with what the artifact IS.
 *
 * Falls back to the bare type noun when there's no usable title, and NEVER emits
 * an `art_…` id in the returned string (that's the whole point). The raw id stays
 * available at the call site for machine correlation; this is the human-facing half.
 */
const ARTIFACT_TYPE_NOUN: Record<string, string> = {
  research: "findings",
  plan: "plan",
  decision: "decision",
  code_change: "code change",
  reasoning: "reasoning",
  spec: "spec",
  changeset: "changeset",
  debrief: "debrief",
  explainer: "explainer",
  page: "page",
};

export function artifactHumanLabel(
  artifact: { type?: string; title?: unknown } | undefined | null,
): string {
  if (!artifact) return "an artifact";
  const type = typeof artifact.type === "string" ? artifact.type : "";
  const noun = ARTIFACT_TYPE_NOUN[type] ?? (type || "artifact");
  const title = typeof artifact.title === "string" ? artifact.title.trim() : "";
  return title ? `${noun} “${title}”` : `the ${noun}`;
}

/** #186 — resolve the text of a REMOVED line for delivery. A comment on a `del`
 *  line anchors to (filePath, oldLine, side:"old"); look the line up in the
 *  changeset's own hunks (already in the artifact) so the agent reads WHAT was
 *  removed, not just where — it knows the human is asking about a deletion, not
 *  the replacement. Returns undefined when the line can't be located. */
function removedLineContent(art: Artifact | undefined, filePath: string, oldLine: number): string | undefined {
  if (!art || art.type !== "changeset") return undefined;
  const files = (art.content as { files?: Array<{ path?: string; hunks?: Array<{ lines?: Array<{ kind?: string; oldLine?: number; content?: string }> }> }> } | null)?.files;
  if (!Array.isArray(files)) return undefined;
  const file = files.find((f) => f.path === filePath);
  if (!file || !Array.isArray(file.hunks)) return undefined;
  for (const h of file.hunks) {
    for (const l of h.lines ?? []) {
      if (l.kind === "del" && l.oldLine === oldLine) return l.content;
    }
  }
  return undefined;
}

/**
 * #160 — a comment the create-time scanner flagged carries a short TEXT-ONLY
 * marker on its rendered line, so the agent knows the human may have pasted a
 * credential (which is now in its context and on disk). Deliberately NOT a new
 * structuredContent key — the healthy-payload contract lock
 * (check-feedback-ledger-health.test.ts) must pass unchanged. Never includes
 * the matched value; the persisted warning itself is labels/pattern/line only.
 */
export function commentSecretNote(c: Comment): string {
  return c.secretWarnings?.length ? " ⚠ possible secret in this comment" : "";
}

/**
 * #204 (code lens F1) — the request analogue of `commentSecretNote`: a human
 * request whose free text tripped the create-time scanner carries a short
 * TEXT-ONLY marker on its delivered line (both the check_feedback request block
 * and the first-call obligations inventory), so the agent knows the human may
 * have pasted a credential into the composer (which is now in its context and on
 * disk). Never includes the matched value; the persisted warning itself is
 * labels/pattern/line only. Deliberately NOT a new structuredContent key — the
 * requests mirror spreads only-when-present, keeping the healthy-payload contract
 * lock (check-feedback-ledger-health.test.ts) unchanged.
 */
export function requestSecretNote(r: Pick<Request, "secretWarnings">): string {
  return r.secretWarnings?.length ? " ⚠ possible secret in this request" : "";
}

/**
 * P2 (round-11 MED 3) — a request fired from a one-click "Explain this
 * file/hunk" affordance carries its SCOPE as structured data, not only inside
 * the human-readable text. Render it as one explicit clause on the delivered
 * line so the agent is told WHAT to scope the explainer to (and what to link
 * `relatedArtifactIds` at) even if the prose drifts. Returns "" for an unscoped
 * request — every pre-P2 request's delivered line stays byte-identical.
 */
export function requestScopeNote(r: Pick<Request, "scope" | "source">): string {
  // P2 review F4 — "authoritative" is a claim about PROVENANCE, so gate it on
  // provenance: only a one-click walk-me-through request has a scope the UI
  // computed. A composer request cannot carry one today, but the invariant was
  // unenforced — a future writer of `scope` would inherit the authority claim
  // for free.
  if (r.source !== "walk_me_through") return "";
  const scope = describeRequestScope(r.scope);
  return scope ? `\n    → SCOPE (from the UI, authoritative): ${scope} — keep the explainer to exactly this.` : "";
}

type CommentRegion =
  | { x?: number; y?: number; w?: number; h?: number; labels?: string[]; elementIds?: string[] }
  | undefined;

/**
 * #140 — a comment anchored to a region of a Mermaid diagram carries the node
 * LABELS it covers TEXTUALLY, never a screenshot. Render the referent as
 * `[AuthGate, Login]` so the agent can find the node in the Mermaid source it
 * authored. Deliberately NOT `elementIds`: those are render-unique
 * (`dp-mmd-7-8-flowchart-A-0`) and mean nothing to the model. Returns "" when
 * the region names no node (a blank-area drag) — nothing useful to append.
 */
function describeRegionRef(region: CommentRegion): string {
  if (!region) return "";
  const labels = (region.labels ?? []).filter((s) => typeof s === "string" && s.length > 0);
  if (labels.length > 0) return `[${labels.join(", ")}]`;
  return "";
}

type CommentHtmlAnchor = Comment["target"]["htmlAnchor"];

/** Clip a delivered anchor string for the PROSE line only (the structured
 *  mirror carries the full, already-capped value). */
function clipProse(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/**
 * #680 slice 2 — a comment pointed at a spot inside a `page` artifact's HTML
 * names that spot TEXTUALLY so the agent can find it in the HTML it authored:
 * the kind, the quoted text, the table headers (cell), the Mermaid node id, the
 * link target, the section it sits in (#714 gap 10), and the CSS locator. e.g.
 * ` — on page cell "Up to 60s" (row "TTL expiry", column "Staleness") (in "Rollout" #rollout) at \`tr:nth-of-type(2) > td:nth-of-type(2)\``.
 */
export function describeHtmlAnchor(a: CommentHtmlAnchor): string {
  if (!a) return "";
  let out = ` — on page ${a.kind}`;
  const quote = a.quote.trim();
  if (quote) out += ` "${clipProse(quote, 120)}"`;
  const headers: string[] = [];
  if (a.table?.row) headers.push(`row "${clipProse(a.table.row, 60)}"`);
  if (a.table?.col) headers.push(`column "${clipProse(a.table.col, 60)}"`);
  if (headers.length) out += ` (${headers.join(", ")})`;
  if (a.nodeId) out += ` (node ${a.nodeId})`;
  if (a.href) out += ` (href ${clipProse(a.href, 120)})`;
  const section = describeAnchorSection(a.section);
  if (section) out += ` (in ${section})`;
  out += ` at \`${a.locator}\``;
  return out;
}

/** #714 gap 10 — `"Rollout" #rollout`, `"Rollout"`, `#rollout`, or "". */
function describeAnchorSection(section: NonNullable<CommentHtmlAnchor>["section"]): string {
  if (!section) return "";
  const parts: string[] = [];
  const heading = section.heading?.trim();
  if (heading) parts.push(`"${clipProse(heading, 80)}"`);
  if (section.id) parts.push(`#${clipProse(section.id, 80)}`);
  return parts.join(" ");
}

/** #680 slice 2 — the structured mirror of a page anchor: every field the agent
 *  needs to place the comment, spread only when present. */
function structuredHtmlAnchor(a: CommentHtmlAnchor): Record<string, unknown> {
  if (!a) return {};
  return {
    htmlAnchor: {
      kind: a.kind,
      locator: a.locator,
      quote: a.quote,
      ...(a.prefix ? { prefix: a.prefix } : {}),
      ...(a.suffix ? { suffix: a.suffix } : {}),
      ...(a.table && (a.table.row || a.table.col) ? { table: { ...(a.table.row ? { row: a.table.row } : {}), ...(a.table.col ? { col: a.table.col } : {}) } } : {}),
      ...(a.nodeId ? { nodeId: a.nodeId } : {}),
      ...(a.href ? { href: a.href } : {}),
      ...(a.version != null ? { version: a.version } : {}),
      ...(a.section && (a.section.heading || a.section.id)
        ? { section: { ...(a.section.heading ? { heading: a.section.heading } : {}), ...(a.section.id ? { id: a.section.id } : {}) } }
        : {}),
    },
  };
}

/**
 * #174 — a decision GRAIN comment (from the "Discuss" workbench) anchors to a
 * PART of an option (optionId + a `pro:N`/`con:N`/`summary` sectionId) or to the
 * decision question itself (`decision:question`). Render the section so the
 * agent knows WHICH pro/con/part the human reacted to — not just the option.
 * Indices are 1-based in the prose to match how the human sees them.
 */
function describeDecisionSection(sectionId: string): string {
  if (sectionId === "decision:question") return "the decision question";
  const m = /^(pro|con)s?:(\d+)$/.exec(sectionId);
  if (m) return `${m[1]} #${Number(m[2]) + 1}`;
  if (sectionId === "summary") return "summary";
  return sectionId;
}

/** #193 E2 — resolve the title (`what`) of a per-ITEM debrief grain so delivery
 *  reads the human back the specific item, not just the lane. `lane` is the
 *  hyphenated grain key (`needs-your-eyes` / `decisions` / `deferred`); `i` is
 *  0-based. Returns undefined when the artifact/item can't be located (delivery
 *  then falls back to the lane + index alone). */
function debriefItemTitle(art: Artifact | undefined, lane: string, i: number): string | undefined {
  if (!art) return undefined;
  const c = art.content as {
    needsYourEyes?: Array<{ what?: string }>;
    decisionsMade?: Array<{ what?: string }>;
    deferred?: Array<{ what?: string }>;
  } | null;
  const arr =
    lane === "needs-your-eyes" ? c?.needsYourEyes :
    lane === "decisions" ? c?.decisionsMade :
    lane === "deferred" ? c?.deferred :
    undefined;
  const what = arr?.[i]?.what;
  return typeof what === "string" && what.trim().length > 0 ? what.trim() : undefined;
}

/**
 * #190 — a debrief GRAIN comment anchors to a PART of the debrief via a
 * `debrief:<section-key>` sectionId (a distinct namespace from decision grains).
 * Render the section so the agent knows WHICH part the human reacted to. Numeric
 * keys (`debrief:0` / `debrief:section:2`) name the ordered walk sections
 * 1-based; named keys (`debrief:summary`, `debrief:needs-your-eyes`) humanize.
 *
 * #193 E2 — a per-ITEM grain within an itemized lane
 * (`debrief:needs-your-eyes:2`, `debrief:decisions:0`, `debrief:deferred:1`)
 * reads the index back WITH the item's own title (`what`), so the agent knows
 * which flagged item — e.g. `needs-your-eyes item #3: The expiry check`. The
 * lane-level keys (`debrief:needs-your-eyes`) still deliver unchanged — old
 * comments carry them (backcompat).
 */
function describeDebriefSection(sectionId: string, art?: Artifact): string {
  const key = sectionId.slice("debrief:".length);
  // #572 B1 — a requirement-claim row (`claim:<escaped raw id>`), BEFORE the
  // per-item lane regex so a numeric-looking id never reads as "claim item #n".
  if (key.startsWith("claim:")) return `requirement claim ${JSON.stringify(decodeClaimSectionKey(key.slice("claim:".length)))} (the agent's account)`;
  if (key === "claims") return "requirement claims (the agent's account)";
  // Ordered-walk sections: `0` / `section:2` → 1-based "section #n".
  const numeric = /^(?:section:)?(\d+)$/.exec(key);
  if (numeric) return `section #${Number(numeric[1]) + 1}`;
  // #193 E2 — per-item grain: `<lane>:<index>` (lane is hyphen-lowercase).
  const item = /^([a-z][a-z-]*):(\d+)$/.exec(key);
  if (item) {
    const lane = item[1]!;
    const i = Number(item[2]);
    const laneWords = lane.replace(/-/g, " ");
    const title = debriefItemTitle(art, lane, i);
    return title ? `${laneWords} item #${i + 1}: ${title}` : `${laneWords} item #${i + 1}`;
  }
  return key.replace(/-/g, " ");
}

/**
 * #190 A2 — an explainer GRAIN comment anchors to a PART of the walk-through via
 * an `explainer:<section-key>` sectionId (its OWN namespace, distinct from
 * decision/debrief grains). Render the section so the agent knows WHICH part of
 * the walk the human reacted to. Numeric keys (`explainer:0`) name the ordered
 * sections 1-based; a named key (`explainer:overview`) humanizes.
 */
function describeExplainerSection(sectionId: string): string {
  const key = sectionId.slice("explainer:".length);
  const m = /^(?:section:)?(\d+)$/.exec(key);
  if (m) return `section #${Number(m[1]) + 1}`;
  return key.replace(/-/g, " ");
}

/**
 * #571 slice 1 — a spec EDGE-PATH grain (`spec:edge-path:<id>`, or a legacy
 * `spec:edge-path:<index>`) reads back 1-based with the edge path's own `path`
 * text, resolved against the CURRENT content so a revision that inserted or
 * reordered paths still names the right one.
 */
function describeSpecEdgePath(sectionId: string, art?: Artifact): string {
  const edgePaths = (art?.content as { edgePaths?: Array<{ id?: unknown; path?: unknown }> } | null | undefined)?.edgePaths;
  const hit = findSpecEdgePath(edgePaths, sectionId);
  if (!hit) return `edge path ${sectionId.slice("spec:edge-path:".length)}`;
  const p = hit.edgePath.path;
  return typeof p === "string" && p.trim().length > 0
    ? `edge path #${hit.index + 1}: ${p.trim()}`
    : `edge path #${hit.index + 1}`;
}

/**
 * #173 — the structured delivery of a region comment, split by artifact kind.
 *
 * A DECISION region comment (target.optionId set — the focused-view region
 * layer threads it through) carries the OPTION + VISUAL + normalized RECT plus
 * label-matched `nearNodes` (the nodes the region covers, by LABEL). mermaid
 * node ids are render-unique (#163), so the labels are what lets the agent
 * re-locate the region in the option's diagram after a re-render — that's why
 * they ride as `nearNodes`, never the ids or the raw rect alone.
 *
 * A plan/spec region comment keeps its historical `region: { labels }` shape
 * (no optionId), byte-for-byte — the healthy-payload contract lock
 * (check-feedback-ledger-health.test.ts) depends on it.
 */
function structuredRegionFields(t: {
  optionId?: string;
  visualId?: string;
  region?: CommentRegion;
}): Record<string, unknown> {
  const region = t.region;
  if (!region) return {};
  if (t.optionId) {
    const nearNodes = (region.labels ?? []).filter((s) => typeof s === "string" && s.length > 0);
    return {
      optionId: t.optionId,
      ...(t.visualId ? { visualId: t.visualId } : {}),
      region: {
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
        ...(nearNodes.length ? { nearNodes } : {}),
      },
    };
  }
  return region.labels?.length ? { region: { labels: region.labels } } : {};
}

/**
 * The structured fields shared by BOTH the question and comment mirrors (their
 * pre-refactor bodies spread this identical tail twice). Key order matches the
 * historical shape exactly. `removedLine` is threaded in from the loc build so
 * the del-side lookup runs once.
 */
function commonTargetFields(c: Comment, removedLine: string | undefined, standaloneVisualId: string | undefined): Record<string, unknown> {
  const { stepIndex, evidenceIndex, alternativeIndex } = c.target;
  return {
    lineStart: c.target.lineStart,
    findingIndex: c.target.findingIndex,
    questionIndex: c.target.questionIndex,
    requirementId: c.target.requirementId,
    ...(c.target.lineStart != null && c.target.lineEnd != null && c.target.lineEnd > c.target.lineStart ? { lineEnd: c.target.lineEnd } : {}),
    ...(stepIndex != null ? { stepIndex } : {}),
    ...(evidenceIndex != null ? { evidenceIndex } : {}),
    ...(alternativeIndex != null ? { alternativeIndex } : {}),
    ...(standaloneVisualId ? { visualId: standaloneVisualId } : {}),
    // #171 — file dimension for a changeset line comment, and the full anchor
    // list for a cross-file thread. Spread only when present so the healthy/
    // no-file payload is byte-for-byte unchanged.
    ...(c.target.filePath ? { filePath: c.target.filePath } : {}),
    // #186 — old-side (removed-line) marking + content. Spread ONLY for a
    // del-side comment so new-side delivery is byte-for-byte unchanged.
    ...(c.target.side === "old" ? { side: "old" as const, ...(removedLine != null ? { removedLine } : {}) } : {}),
    ...(Array.isArray(c.target.anchors) && c.target.anchors.length >= 2 ? { anchors: c.target.anchors } : {}),
    // #140/#173 — a plan/spec region comment carries ONLY the human-meaningful
    // labels (byte-for-byte as before); a DECISION region comment (optionId set)
    // carries optionId + visualId + rect + nearNodes so the anchor survives a
    // re-render (#163). See structuredRegionFields.
    ...structuredRegionFields(c.target),
    // #680 slice 2 — a page anchor (element / text / cell / diagram node /
    // link). Spread only when present so every other payload is unchanged.
    ...structuredHtmlAnchor(c.target.htmlAnchor),
  };
}

/** Which bucket a delivered comment lands in (drives the caller's prose block +
 *  structured array). */
export type DeliveryBucket = "suggestion" | "question" | "comment";

export interface CommentDelivery {
  bucket: DeliveryBucket;
  /** The exact prose line to push into the bucket's block. */
  prose: string;
  /** The structured mirror to push into the bucket's array. */
  structured: Record<string, unknown>;
  /** #187 — true ONLY when a delivered QUESTION or COMMENT (never a suggestion)
   *  is a late follow-up — drives the one guidance paragraph the caller appends. */
  isFollowUp: boolean;
}

/**
 * #727 — a page comment the human re-anchored is delivered at its CURRENT
 * spot (its latest re-anchor). The note covers only the moves the agent has
 * not been delivered yet (those after `reanchorsSeen`):
 *  - never read: one parenthetical naming the original spot;
 *  - read before (the first unseen move is marked `requeued`): RE-ANCHORED BY
 *    THE HUMAN, from the spot it last saw, and that it is the same comment;
 *  - no unseen move (re-delivered for another reason): no note.
 * Undefined for a comment that never moved, so every other delivery is
 * byte-for-byte unchanged.
 */
function reanchorDelivery(c: Comment, arts: Artifact[]): { view: Comment; note: string; fields: Record<string, unknown> } | undefined {
  const list = Array.isArray(c.reanchors) ? c.reanchors : [];
  const effective = effectivePageAnchor(c);
  if (list.length === 0 || !effective.reanchored || !effective.htmlAnchor) return undefined;
  const view = { ...c, target: { ...c.target, artifactId: effective.artifactId, htmlAnchor: effective.htmlAnchor } };
  const seen = Math.min(list.length, typeof c.reanchorsSeen === "number" && c.reanchorsSeen > 0 ? Math.floor(c.reanchorsSeen) : 0);
  const unseen = list.slice(seen);
  if (unseen.length === 0) return { view, note: "", fields: { reanchorCount: list.length } };
  const read = unseen.some((r) => r?.requeued);
  // The spot the agent last saw: the move at `seen`, else the original.
  const lastSeen = list[seen - 1];
  const from: ReanchoredFrom = read && lastSeen
    ? { htmlAnchor: lastSeen.htmlAnchor, version: lastSeen.version }
    : originalAnchor(c, arts);
  const spot = (a: ReanchoredFrom) => {
    const quote = a.htmlAnchor?.quote.trim();
    const where = quote ? `"${clipProse(quote, 80)}"` : a.htmlAnchor ? `\`${clipProse(a.htmlAnchor.locator, 80)}\`` : "its earlier spot";
    return `${where}${a.version != null ? ` on v${a.version}` : ""}`;
  };
  const note = read
    ? ` → RE-ANCHORED BY THE HUMAN: they moved this comment to a new spot (from ${spot(from)}). It is the same comment: if you already handled it, don't redo it.`
    : ` (re-anchored by the human; originally ${spot(from)})`;
  return {
    view,
    note,
    fields: {
      reanchoredFrom: {
        ...(from.htmlAnchor ? structuredHtmlAnchor(from.htmlAnchor) : {}),
        ...(from.version != null ? { version: from.version } : {}),
      },
      reanchorCount: list.length,
    },
  };
}

/**
 * Deliver ONE unacknowledged artifact comment: decide its bucket and produce the
 * exact prose line + structured object. Houses every per-lane branch once; the
 * caller dispatches on `bucket` into questionLines/suggestionLines/otherLines and
 * their structured arrays. `artsForTargets` is the current artifact snapshot,
 * used to resolve titles/options/removed-line content.
 */
export function deliverComment(original: Comment, artsForTargets: Artifact[]): CommentDelivery {
  const reanchor = original.suggestion ? undefined : reanchorDelivery(original, artsForTargets);
  const c = reanchor?.view ?? original;
  const reanchorNote = reanchor?.note ?? "";
  // #172 — a first-class suggested edit. The agent MUST respond via
  // answer_question. Deliver it prominently with the full original/
  // replacement so the response needs no re-derivation from the diff.
  if (c.suggestion) {
    const s = c.suggestion;
    const range = s.lineEnd > s.lineStart ? `${s.lineStart}–${s.lineEnd}` : `${s.lineStart}`;
    const loc = `${c.target.filePath ?? "code"}:${range}`;
    const summary = suggestionSummary(c.target.filePath, s.lineStart, s.lineEnd);
    const why = c.content.trim();
    const note = why.length > 0 && why !== summary ? why : undefined;
    const respond = `answer_question commentId="${c.id}"`;
    const tookCounter = s.state === "applied" && !!s.counter && s.appliedInVersion == null;
    let prose: string;
    if (s.state === "insisted" && s.appliedInVersion == null) {
      prose =
        `- 🔧 INSISTED EDIT [${loc}]${commentSecretNote(c)} The human INSISTED on their exact version after your counter — apply it VERBATIM, do not re-argue:\n${s.replacementText}\n    → ${respond} suggestionState:"applied" appliedInVersion:<the version you just shipped it in>.`;
    } else if (tookCounter) {
      // A counter can be reason-only (no replacement code). Tell the agent
      // to revise per the reason rather than "apply your counter-proposal"
      // when there's no concrete code to apply.
      const counterBody = s.counter?.replacementText
        ? `apply your counter-proposal:\n${s.counter.replacementText}`
        : `revise the code per your counter's reasoning${s.counter?.reason ? ` ("${s.counter.reason}")` : ""}`;
      prose =
        `- 🔧 COUNTER ACCEPTED [${loc}]${commentSecretNote(c)} The human TOOK YOUR COUNTER — ${counterBody} and stamp the version.\n    → ${respond} suggestionState:"applied" appliedInVersion:<the version you just shipped it in>.`;
    } else {
      // pending (the common case)
      prose =
        `- 🔧 SUGGESTED EDIT [${loc}]${commentSecretNote(c)} The human proposes replacing:\n${s.originalText}\n  with:\n${s.replacementText}${note ? `\n  Why: ${note}` : ""}\n    → Respond via ${respond}: suggestionState:"applied" (+ appliedInVersion) to ship it verbatim or with an extension you name in \`answer\`, OR suggestionState:"countered" (+ your reason in \`answer\`) to propose a different edit.`;
    }
    return {
      bucket: "suggestion",
      prose,
      structured: {
        commentId: c.id,
        artifactId: c.target.artifactId,
        state: s.state,
        file: c.target.filePath,
        lineStart: s.lineStart,
        lineEnd: s.lineEnd,
        originalText: s.originalText,
        replacementText: s.replacementText,
        ...(note ? { note } : {}),
        ...(s.counter ? { counter: s.counter } : {}),
        // #187 — a suggested edit posted to an approved artifact is a follow-up;
        // spread only when stamped so normal delivery stays byte-unchanged.
        ...(c.followUp ? { followUp: true as const } : {}),
      },
      isFollowUp: false,
    };
  }

  let loc = c.target.artifactId;
  // #171 — a changeset line comment carries a file dimension (path + line),
  // so deliver it as `art_x path/to/file.ts:12` rather than a bare
  // `art_x:12` the agent can't place across a multi-file change.
  if (c.target.filePath) loc += ` ${c.target.filePath}`;
  if (c.target.lineStart != null) {
    loc += `:${c.target.lineStart}`;
    if (c.target.lineEnd != null && c.target.lineEnd > c.target.lineStart) loc += `-${c.target.lineEnd}`;
  }
  // Skeleton plans, parity PR 2 — a line comment on the plan card's skeleton
  // code names the fence (and step) it sits in, or says it is a structural
  // line outside every fence. Only for snapshot visuals: every other comment
  // is byte-unchanged.
  const skeletonLine = describeSkeletonLine(
    artsForTargets.find((a) => a.id === c.target.artifactId),
    c.target.visualId,
    c.target.lineStart,
    c.target.skeletonAnchor,
    c.createdAt,
  );
  if (skeletonLine) loc += skeletonLine;
  // #186 — an OLD-side comment is about a REMOVED line. Mark it so the agent
  // reads this as "why did you delete this?", not a note on the replacement,
  // and inline the removed line's content (pulled from the changeset hunks)
  // so the ask is self-contained: `path:26 (removed line: "const s = …")`.
  let removedLine: string | undefined;
  if (c.target.side === "old" && c.target.filePath && c.target.lineStart != null) {
    removedLine = removedLineContent(
      artsForTargets.find((a) => a.id === c.target.artifactId),
      c.target.filePath,
      c.target.lineStart,
    );
    loc += removedLine != null ? ` (removed line: "${removedLine}")` : ` (removed line)`;
  }
  // #171 — a CROSS-FILE thread (2+ anchors) names every location it binds
  // so the agent sees the invariant spans files (e.g. session.ts:12 ↔
  // middleware.ts:31).
  const anchors = Array.isArray(c.target.anchors) ? c.target.anchors : [];
  if (anchors.length >= 2) {
    loc += ` — cross-file: ${anchors.map((a) => `${a.filePath}:${a.lineStart}`).join(" ↔ ")}`;
  }
  if (c.target.findingIndex != null) loc += ` (finding #${c.target.findingIndex + 1})`;
  if (c.target.evidenceIndex != null) loc += ` (evidence #${c.target.evidenceIndex + 1})`;
  if (c.target.stepIndex != null && !c.target.requirementId) {
    const label = c.target.sectionId === "requirement" ? "requirement" : "step";
    loc += ` (${label} #${c.target.stepIndex + 1})`;
  }
  if (c.target.alternativeIndex != null) loc += ` (alternative #${c.target.alternativeIndex + 1})`;
  const visualId = c.target.visualId;
  const standaloneVisualId = visualId && !c.target.region && !isSkeletonVisualId(visualId) ? visualId : undefined;
  if (standaloneVisualId) loc += ` (visual ${clipProse(standaloneVisualId, 120)})`;
  // D8 review [BLOCKER] — question answers and requirement comments
  // arrived UNTAGGED: the human clicked Comment on "Which DB?", typed
  // "Postgres", and the agent got a bare artifact-level comment with no
  // clue which open question it answered. Tag both, resolving the
  // question TEXT so terse answers ("yes") stay unambiguous.
  if (c.target.questionIndex != null) {
    const art = artsForTargets.find((a) => a.id === c.target.artifactId);
    const qs = (art?.content as { openQuestions?: string[] } | undefined)?.openQuestions;
    const qText = qs?.[c.target.questionIndex];
    loc += qText
      ? ` (answers open question #${c.target.questionIndex + 1}: "${qText}")`
      : ` (answers open question #${c.target.questionIndex + 1})`;
  }
  if (c.target.requirementId) loc += ` (requirement ${c.target.requirementId})`;
  // #173 — a decision region comment names the OPTION it anchors to, so the
  // agent knows which option's diagram the region belongs to (the anchor is
  // optionId + visualId + region together). Resolve the option TITLE from
  // the decision artifact's content so terse regions stay placeable.
  if (c.target.optionId) {
    const art = artsForTargets.find((a) => a.id === c.target.artifactId);
    const opts = (art?.content as { options?: Array<{ id?: string; title?: string }> } | undefined)?.options;
    const optTitle = opts?.find((o) => o.id === c.target.optionId)?.title;
    loc += optTitle ? ` (option "${optTitle}")` : ` (option ${c.target.optionId})`;
  }
  // #174 — a decision GRAIN comment names the option PART it anchors to (a
  // specific pro/con/summary, or the decision question). Kept in its OWN
  // block (adjacent to #173's optionId block) so slice-1 merges cleanly.
  // Gated so it fires ONLY for workbench grain sections (optionId + section,
  // or a `decision:*` section) — never the internal revision-request /
  // horizon-check sectionIds, which carry neither and stay untouched.
  if (c.target.sectionId && (c.target.optionId || c.target.sectionId.startsWith("decision:"))) {
    loc += ` — ${describeDecisionSection(c.target.sectionId)}`;
  }
  // #190 — a debrief grain comment names the debrief part it anchors to. Its
  // OWN block (distinct namespace: `debrief:*`, never optionId) so it can't
  // collide with the decision grain block above.
  if (c.target.sectionId && c.target.sectionId.startsWith("debrief:")) {
    const art = artsForTargets.find((a) => a.id === c.target.artifactId);
    loc += ` — ${describeDebriefSection(c.target.sectionId, art)}`;
  }
  // #190 A2 — an explainer grain comment names the walk-through part it anchors
  // to. Its OWN block (distinct namespace: `explainer:*`, never optionId) so it
  // can't collide with the decision or debrief grain blocks.
  if (c.target.sectionId && c.target.sectionId.startsWith("explainer:")) {
    loc += ` — ${describeExplainerSection(c.target.sectionId)}`;
  }
  // #571 — a spec edge-path comment names the edge path it anchors to, by its
  // own text (the grain is a stable id or a legacy index), so a terse "what
  // about retries?" is placeable. Own namespace (`spec:edge-path:*`), no collision with the above.
  if (c.target.sectionId && c.target.sectionId.startsWith("spec:edge-path:")) {
    const art = artsForTargets.find((a) => a.id === c.target.artifactId);
    loc += ` — ${describeSpecEdgePath(c.target.sectionId, art)}`;
  }
  // #140 — a region comment names the diagram nodes it covers TEXTUALLY so
  // the agent can find them in the Mermaid source it authored (no image).
  // e.g. "— on region [AuthGate, Login]". Labels preferred; ids as a
  // fallback. A region carrying neither is skipped (nothing to say).
  const regionRef = describeRegionRef(c.target.region);
  if (regionRef) loc += ` — on region ${regionRef}`;
  // #680 slice 2 — a page comment names the exact spot it points at.
  loc += describeHtmlAnchor(c.target.htmlAnchor);

  // #187 — a FOLLOW-UP comment (posted to an already-approved artifact via the
  // late lane; the store stamps `followUp` authoritatively) is delivered
  // clearly distinguished: a per-line prose prefix naming the approved artifact
  // + one guidance paragraph (the caller appends it), so the agent treats it as
  // NEW INPUT, not a review reopening. A normal comment has `followUp` absent →
  // prefix is "", no structured flag: byte-for-byte-unchanged delivery.
  // "APPROVED/RESOLVED" — a decision reaches this lane via `approved` status but
  // reads as "resolved" to the human; the pair covers both without a per-type
  // branch.
  const followUpPrefix = c.followUp
    ? `[follow-up on the APPROVED/RESOLVED artifact "${artsForTargets.find((a) => a.id === c.target.artifactId)?.title ?? c.target.artifactId}"] `
    : "";

  // X4 — the HUMAN LABEL leads the per-loop prose the agent reads on EVERY human
  // comment/question, so it echoes what the artifact IS ("changeset “…”", "the
  // plan") instead of parroting the raw `art_…` id. The id stays inside the
  // `[loc]` bracket for machine correlation (and `loc` keeps its file/line/grain
  // dimensions). This closes the dominant leak the carryover/revision/follow-up
  // lanes already handle, and makes the SKILL claim TRUE on the main path.
  const humanLabel = artifactHumanLabel(artsForTargets.find((a) => a.id === c.target.artifactId));

  if (c.intent === "question" && !c.answeredByCommentId) {
    return {
      bucket: "question",
      prose: `- ❓ QUESTION ${humanLabel} [${loc}] ${followUpPrefix}${c.content}${commentSecretNote(c)}${reanchorNote}\n    → Answer via answer_question with commentId="${c.id}"`,
      structured: {
        commentId: c.id,
        artifactId: c.target.artifactId,
        content: c.content,
        // #187 — spread ONLY when the store stamped it (posted to an approved
        // artifact via the late lane) so normal delivery is byte-unchanged.
        ...(c.followUp ? { followUp: true as const } : {}),
        ...commonTargetFields(c, removedLine, standaloneVisualId),
        ...(reanchor?.fields ?? {}),
      },
      isFollowUp: !!c.followUp,
    };
  }
  // #680 slice 4 — a page "Rule this out": the human recorded the anchored
  // text as a rejected stance, and this comment carries their reason. Said
  // plainly so the agent knows the gate now refuses that phrase, not just that
  // someone commented. Spread only when present: every other comment is
  // byte-for-byte unchanged.
  const ruleOutNote = c.ruleOut
    ? ` → RULED OUT: recorded as a page-only rejected stance ("${clipProse(c.ruleOut.description, 120)}"). A page whose text still contains it (present_page, a page revise, a watched-file save) is now refused with this reason; take it out of this page. Other tools are not affected.`
    : "";
  // #714 — the human resolved this plain comment themselves (Resolve on the
  // page review queue, the same humanResolvedAt stamp as "Mark resolved").
  // Spread only when set: every other comment is byte-for-byte unchanged.
  // #725 — an explicit null is a WITHDRAWN resolve (Reopen): the comment
  // was re-queued, so say why it is back.
  const resolvedNote = c.humanResolvedAt
    ? " → RESOLVED BY THE HUMAN: they marked this done themselves; no change is needed for it unless they reopen it."
    : c.humanResolvedAt === null
      ? " → REOPENED BY THE HUMAN: they had marked this done, then reopened it; it needs your attention again."
      : "";
  return {
    bucket: "comment",
    prose: `- ${c.ruleOut ? "🚫 " : ""}${humanLabel} [${loc}] ${followUpPrefix}${c.content}${commentSecretNote(c)}${reanchorNote}${ruleOutNote}${resolvedNote}`,
    structured: {
      id: c.id,
      artifactId: c.target.artifactId,
      kind: "comment",
      content: c.content,
      // #187 — see the question path: present only for a late follow-up.
      ...(c.followUp ? { followUp: true as const } : {}),
      ...(c.ruleOut ? { ruleOut: { description: c.ruleOut.description } } : {}),
      ...(c.humanResolvedAt ? { humanResolvedAt: c.humanResolvedAt } : {}),
      ...(c.humanResolvedAt === null ? { reopenedByHuman: true as const } : {}),
      ...commonTargetFields(c, removedLine, standaloneVisualId),
      ...(reanchor?.fields ?? {}),
    },
    isFollowUp: !!c.followUp,
  };
}
