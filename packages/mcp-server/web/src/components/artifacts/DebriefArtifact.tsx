import { AllowedOnceSection } from "../AllowedOnce";
import { useMemo, useState, type ReactNode } from "react";
import type { Artifact, Comment, DebriefContent } from "@deeppairing/shared";
import { coerceDebriefContent, coercePlanContent } from "@deeppairing/shared";
import { useArtifactStore } from "../../stores/artifact";
import { useChainComments } from "../../hooks/useChainComments";
import { placeFindingComments, type FindingLike } from "../../lib/findingThreads";
import { EarlierThreads } from "../EarlierThreads";
import { SimpleMarkdown } from "../SimpleMarkdown";
import { ConceptBadge } from "../ConceptBadge";
import { ArtifactVisuals } from "../ArtifactVisuals";
import { CommentThread } from "../CommentThread";
import { ArtifactStatusActions } from "./ArtifactStatusActions";
import { renderEvidence } from "./ResearchArtifact";
import { OpenQuestionSection } from "./OpenQuestionSection";
import { useWriteLock } from "../../hooks/useWriteLock";
import { WalkMeThroughButton } from "../WalkMeThrough";
import { SpeechIcon } from "../icons/ArtifactIcons";
import { DebriefClaims } from "./DebriefClaims";
import { useReplayStore } from "../../stores/replay";
import { focusExactArtifact } from "../../lib/plan-step-comments";

/**
 * #190 — the end-of-feature DEBRIEF renderer (the comprehension surface).
 *
 * A debrief is written in SECOND PERSON to your pair: here's what we built and
 * why, the calls I made without you (the accountability block), what I'd like
 * your eyes on, and what I left for later — with an ask-anything thread at the
 * bottom.
 *
 * Reuse, not rebuild:
 *   - concepts → ConceptBadge (the shared dense concept treatment DecisionCard +
 *     CodeChangeArtifact already use — the learning lever: name the pattern).
 *   - evidence → renderEvidence/EvidenceItem exported from ResearchArtifact (the
 *     exact Evidence + CommentableCode + FileViewer wiring).
 *   - the ask-anything + per-block grain composers → CommentThread (Comment +
 *     Ask intents), the same component the decision workbench threads.
 *   - the shared report actions → ArtifactStatusActions (Got it / Request changes
 *     / Reject), dropped in like every other renderer.
 *
 * Grain commenting: every block is commentable at a sectionId grain the server
 * delivery layer already parses — EXACTLY:
 *   - summary          → `debrief:summary`
 *   - ordered walk[i]  → `debrief:<i>`  (0-based)
 *   - decisionsMade    → `debrief:decisions`
 *   - needsYourEyes    → `debrief:needs-your-eyes`
 *   - deferred         → `debrief:deferred`
 *   - #572 B1 claims   → `debrief:claims` / `debrief:claim:<escaped id>`
 */

interface DebriefArtifactProps {
  artifact: Artifact;
}

type ArtifactReference = { target: Artifact; replaying: boolean } | { id: string; reason: string };

function resolveReference(
  artifacts: Artifact[],
  id: string,
  sessionId: string,
  replayCursor: string | null,
  expectedType?: "changeset",
): ArtifactReference {
  const [target, duplicate] = artifacts.filter((candidate) => candidate.id === id);
  // Exact navigation still takes a bare ID. A sibling collision cannot be
  // opened safely even when one matching artifact belongs to this session.
  if (duplicate) return { id, reason: "artifact ID is ambiguous" };
  if (!target || !sessionId || target.sessionId !== sessionId) {
    return { id, reason: "artifact unavailable in this session" };
  }
  if (expectedType && target.type !== expectedType) return { id, reason: "expected a changeset" };
  if (replayCursor && target.createdAt > replayCursor) return { id, reason: "artifact appears later in replay" };
  return { target, replaying: replayCursor !== null };
}

/** A shared path is a place to inspect, never a claim about step completion. */
function PlanPathComparison({ plan, changeset }: { plan: Artifact; changeset: Artifact }) {
  const { steps } = coercePlanContent(plan.content);
  const files = changeset.content?.files;
  if (!steps.length || !Array.isArray(files)) return null;

  // Only project paths. A changeset may contain a large diff or a deletion.
  const changed = new Set<string>();
  for (const file of files) {
    if (typeof file?.path === "string" && file.path.trim()) changed.add(file.path);
  }
  if (files.length && !changed.size) return null;

  return (
    <details className="text-xs text-text-secondary">
      <summary className="cursor-pointer font-medium text-text-primary">Plan steps and matching file paths</summary>
      <p className="mt-2">
        Plan v{plan.version} · Changeset v{changeset.version}. A matching path can include a deletion.
        Open the changeset above to check the work.
      </p>
      <ol className="mt-2 list-decimal space-y-2 pl-5">
        {steps.map((step, i) => {
          const paths = new Set((step.files ?? [])
            .map((file) => typeof file === "string" ? file : file.filePath)
            .filter((path) => typeof path === "string" && path.trim()));
          return (
            <li key={i} className="break-words">
              <span className="text-text-primary">{step.description || `Step ${i + 1}`}</span>
              {paths.size === 0 && <div className="text-text-muted">No files named directly on this step</div>}
              {[...paths].map((path) => (
                <div key={path} className="flex flex-wrap items-baseline gap-x-2">
                  <code className="break-all whitespace-pre-wrap">{path}</code>
                  <span>{changed.has(path) ? "In changeset" : "Not listed in changeset"}</span>
                </div>
              ))}
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function ArtifactRefLink({ reference, label }: { reference: ArtifactReference; label?: string }) {
  if ("reason" in reference) {
    return (
      <span data-testid="debrief-artifact-ref-unavailable" className="text-2xs text-text-muted break-all">
        {reference.id} ({reference.reason})
      </span>
    );
  }
  const { target } = reference;
  // Replays retain final statuses, which can disclose later decisions.
  const description = `${target.title || target.id} · v${target.version}${reference.replaying ? "" : ` (${target.status})`}`;
  return (
    <button
      type="button"
      onClick={() => focusExactArtifact(target.id)}
      data-testid="debrief-artifact-ref"
      className="inline-flex max-w-full items-center gap-1 px-2 py-0.5 bg-surface-elevated border border-border-subtle
                 rounded text-2xs text-text-secondary hover:border-accent-blue hover:text-accent-blue transition-colors"
      title={`Open ${description} · ${target.id}`}
    >
      <span aria-hidden="true">↗</span>
      <span className="min-w-0 break-words text-left">{label ? `${label} ${description}` : description}</span>
    </button>
  );
}

/**
 * A lightweight per-block grain-comment surface. Renders the block's existing
 * grain thread (if any) and a "💬 Comment" toggle that reveals a scoped
 * CommentThread posting to `{ artifactId, sectionId }`. Kept deliberately small
 * — the workbench's rail pattern, distilled to one block.
 */
function BlockGrain({
  artifactId,
  sectionId,
  label,
  comments,
  readOnly = false,
}: {
  artifactId: string;
  sectionId: string;
  label: string;
  comments: Comment[];
  /** #207 (I2) — on a retracted/terminal ("closed") or replayed ("frozen")
   *  debrief the grain composer is withheld: the "💬 Comment" toggle is pulled
   *  and, when a prior thread exists, its CommentThread renders read-only (posted
   *  history stays, composer gone). A comment here would otherwise reach the agent
   *  as actionable feedback on a debrief it already took back. */
  readOnly?: boolean;
}) {
  const grain = useMemo(
    () => comments.filter((c) => c.target.sectionId === sectionId),
    [comments, sectionId],
  );
  const [open, setOpen] = useState(false);
  // When read-only the "+ Comment" toggle never appears, so only reveal an
  // existing thread (read-only); an empty block renders nothing at all.
  const show = readOnly ? grain.length > 0 : open || grain.length > 0;

  return (
    <div className="mt-2">
      {!show && !readOnly && (
        <button
          type="button"
          data-grain-affordance
          onClick={() => setOpen(true)}
          aria-label={`Comment on ${label}`}
          className="inline-flex items-center gap-1 text-2xs text-text-muted hover:text-accent-blue transition-colors press-scale"
        >
          <span aria-hidden="true" className="inline-flex items-center"><SpeechIcon className="w-3 h-3" /></span> Comment
        </button>
      )}
      {show && (
        <div className="rounded-lg border border-border-default bg-surface-elevated p-2.5">
          <div className="text-2xs uppercase tracking-wide text-text-muted font-semibold mb-1.5">
            Comment on {label}
          </div>
          <CommentThread
            artifactId={artifactId}
            comments={grain}
            target={{ artifactId, sectionId }}
            placeholder={`Comment on ${label} — the agent sees it anchored here…`}
            submitLabel="Comment"
            textareaLabel={`Comment on ${label}`}
            secondarySubmitLabel="Ask"
            secondarySubmitTitle={`Ask the agent a question about ${label}`}
            readOnly={readOnly}
            // When the user reveals this block's composer via "+ Comment"
            // (`open`), drop the caret in it. `open` is false on load — a block
            // shown only because a prior thread exists never grabs focus.
            focusOnOpen={open}
          />
        </div>
      )}
    </div>
  );
}

/** A titled block wrapper: heading + content + its grain-comment surface. */
function DebriefBlock({
  artifactId,
  sectionId,
  title,
  comments,
  children,
  readOnly = false,
}: {
  artifactId: string;
  sectionId: string;
  title: string;
  comments: Comment[];
  children: ReactNode;
  readOnly?: boolean;
}) {
  return (
    <section className="bg-surface-secondary rounded-lg border border-white/[0.06] p-3.5 space-y-2">
      <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">{title}</h3>
      {children}
      <BlockGrain artifactId={artifactId} sectionId={sectionId} label={title} comments={comments} readOnly={readOnly} />
    </section>
  );
}

const sectionsOf = (a: Artifact): FindingLike[] =>
  (coerceDebriefContent(a.content).sections ?? []).map((s) => ({ title: s.title, detail: s.body, evidence: s.evidence }));

export function DebriefArtifact({ artifact }: DebriefArtifactProps) {
  // Coercion boundary — turn raw/partial/legacy content into a fully-shaped
  // DebriefContent so the renderer can trust the shape (mirrors how
  // ResearchArtifact / ChangesetArtifact memoize their coercers at the source).
  const content = useMemo<DebriefContent>(
    () => coerceDebriefContent(artifact.content),
    [artifact.content],
  );
  const chainComments = useChainComments(artifact.id);
  const artifacts = useArtifactStore((s) => s.artifacts);
  // A position means nothing across versions: earlier comments are matched to
  // this version by content, or listed apart.
  const { placed: comments, earlier } = useMemo(
    () => placeFindingComments(artifact, artifacts, chainComments, sectionsOf),
    [artifact, artifacts, chainComments],
  );
  const replayCursor = useReplayStore((s) => (s.active ? s.cursor : null));
  const referenceFor = (id: string, expectedType?: "changeset") =>
    resolveReference(artifacts, id, artifact.sessionId, replayCursor, expectedType);
  // #207 (I2) — the WRITE AXIS, via the shared useWriteLock hook. A retracted
  // (→ "closed") or replayed (→ "frozen") debrief withholds EVERY composer it
  // hosts: per-item + per-block grain (BlockGrain), the walk's evidence gutters
  // (renderEvidence), the open questions, and the ask-anything thread. Draft
  // ("review") stays writable; approved ("follow_up") STAYS late-commentable (the
  // #187 lane). Posted history stays readable throughout.
  const writeLocked = useWriteLock(artifact.status);

  const sections = content.sections ?? [];
  const decisionsMade = content.decisionsMade ?? [];
  const needsYourEyes = content.needsYourEyes ?? [];
  const deferred = content.deferred ?? [];
  const openQuestions = content.openQuestions ?? [];

  // S2 (round-14 "THE DEFAULTS") — DEEP-BY-DEFAULT. The debrief is the
  // comprehension surface, so it now leads with the story and OPENS the walk:
  // summary → diagrams → walk (EXPANDED) → decisionsMade → needs-your-eyes →
  // deferred. A human reading TO UNDERSTAND gets story → picture → deep walk
  // above the fold instead of an action queue.
  //
  // O2 (#230) shipped the collapse deliberately for the SKIMMER — that stays:
  // the toggle still fully collapses the walk (walkOpen === false hides it), so
  // a skimmer is one click from the 30-second view. We only flip the DEFAULT.
  // A section carrying a live grain thread ALSO defaults expanded (unchanged —
  // now subsumed by the open default, but preserved so it can never regress):
  // walkOpen === null means "use the derived default", which is `walkHasThread
  // || true` === always open; an explicit toggle wins either way.
  const walkHasThread = useMemo(
    () => sections.some((_, i) => comments.some((c) => c.target.sectionId === `debrief:${i}`)),
    [sections, comments],
  );
  const walkDefaultOpen = true;
  const [walkOpen, setWalkOpen] = useState<boolean | null>(null);
  const walkExpanded = walkOpen ?? walkDefaultOpen;

  // S2 — the needs-your-eyes lane moved BELOW the walk (comprehension-first), so
  // a reader reviewing-TO-ACT keeps a compact, prominent "N need your eyes ▾"
  // jump affordance at the very top that scrolls straight to the action layer.
  // Both flows are served: understand (top-down) and act (one jump).
  const needsEyesSectionId = "debrief-needs-your-eyes-section";

  return (
    <div className="space-y-4">
      {/* S2 — the ACT-flow affordance. needs-your-eyes now lives below the walk
          (comprehension-first), so a reader reviewing to ACT gets a compact,
          prominent count-pill at the very top that jumps straight to it. The
          understand-flow reads top-down; the act-flow is one click. Kept out of
          the way of the story but visually distinct (accent-blue, the "look here"
          tone the full lane carries). */}
      {needsYourEyes.length > 0 && (
        <button
          type="button"
          data-testid="debrief-needs-eyes-jump"
          onClick={() =>
            document.getElementById(needsEyesSectionId)?.scrollIntoView?.({ behavior: "smooth", block: "start" })
          }
          aria-label={`${needsYourEyes.length} item${needsYourEyes.length === 1 ? "" : "s"} need your eyes — jump to them`}
          className="inline-flex items-center gap-1.5 rounded-full border border-accent-blue/30 bg-accent-blue-dim/20
                     px-2.5 py-1 text-2xs font-medium text-accent-blue hover:bg-accent-blue-dim/40
                     focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-blue transition-colors press-scale"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-accent-blue shrink-0" aria-hidden="true" />
          <span>
            {needsYourEyes.length} need{needsYourEyes.length === 1 ? "s" : ""} your eyes
          </span>
          <span aria-hidden="true">▾</span>
        </button>
      )}

      {/* Summary — the narrative headline, always present. */}
      <DebriefBlock
        artifactId={artifact.id}
        sectionId="debrief:summary"
        title="What we built"
        comments={comments}
        readOnly={writeLocked}
      >
        <SimpleMarkdown text={content.summary} className="prose-field text-sm text-text-secondary space-y-2" />
      </DebriefBlock>

      {/* #572 B1 — the agent's account against its pinned brief (claims, not
          acceptance). Self-hides on a legacy debrief (no pin, claims or link
          diagnostic), in replay, and until the current binding hydrates. */}
      <DebriefClaims
        artifact={artifact}
        grain={(sectionId, label) => (
          <BlockGrain artifactId={artifact.id} sectionId={sectionId} label={label} comments={comments} readOnly={writeLocked} />
        )}
      />

      {/* R4 P-B (#284) — visuals framing the debrief ("here's the shape of what
          we built"). Self-hides when absent; the shared component carries
          region-comments. Before R4 these were silently stripped at parse. */}
      <ArtifactVisuals artifactId={artifact.id} visuals={content.visuals ?? []} readOnly={writeLocked} />

      {/* The ordered walk of what changed — collapsed behind a disclosure (O2).
          Skimmers keep needs-your-eyes + summary above; deep readers are one
          click away. Auto-expanded when a section holds a live comment thread. */}
      {/* P2 fix 5 (round-11 MED) — the disclosure toggle below used to be
          BYTE-IDENTICAL to the static section headings ("WHAT WE BUILT"): same
          size, weight, muted color, uppercase, default cursor — so a skimmer read
          "FULL WALK-THROUGH (3 SECTIONS)" as an empty section and never clicked
          it. It now reads as a CONTROL: bordered pill on the surface, a chevron
          that rotates, hover background, sentence case (no heading mimicry),
          pointer cursor. */}
      {sections.length > 0 && (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setWalkOpen((v) => !(v ?? walkDefaultOpen))}
            aria-expanded={walkExpanded}
            data-testid="debrief-walk-toggle"
            className="group inline-flex items-center gap-1.5 cursor-pointer rounded-md border border-border-default
                       bg-surface-elevated px-2.5 py-1 text-xs font-medium text-text-secondary
                       hover:bg-surface-hover hover:text-accent-blue hover:border-accent-blue/50
                       focus-visible:text-accent-blue focus-visible:outline-none
                       focus-visible:ring-1 focus-visible:ring-accent-blue transition-colors"
          >
            <span
              aria-hidden="true"
              className={`text-text-muted transition-transform group-hover:text-accent-blue ${walkExpanded ? "rotate-90" : ""}`}
            >
              ▸
            </span>
            <span>
              {walkExpanded ? "Hide the walk" : "Show the full walk-through"} ({sections.length} section{sections.length === 1 ? "" : "s"})
            </span>
            {!walkExpanded && walkHasThread && (
              <span className="text-2xs text-accent-blue font-medium">· has your comments</span>
            )}
          </button>
          {walkExpanded && sections.map((section, i) => {
            const sectionId = `debrief:${i}`;
            const grain = comments.filter((c) => c.target.sectionId === sectionId);
            const changeset = section.changesetRef ? referenceFor(section.changesetRef, "changeset") : null;
            const refs = [...new Set(section.artifactRefs)].map((id) => ({ id, ref: referenceFor(id) }));
            const [plan, secondPlan] = refs.flatMap(({ ref }) =>
              "target" in ref && ref.target.type === "plan" ? [ref.target] : [],
            );
            return (
              <section
                key={i}
                data-comment-anchor={sectionId}
                className="bg-surface-secondary rounded-lg border border-white/[0.06] p-3.5 space-y-2"
              >
                <div className="text-sm font-semibold text-text-primary">{section.title}</div>
                {section.body && (
                  <SimpleMarkdown text={section.body} className="prose-field text-xs text-text-secondary space-y-1" />
                )}

                {/* Concepts — the learning lever (reuse ConceptBadge). */}
                {Array.isArray(section.concepts) && section.concepts.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {section.concepts.map((c, ci) => (
                      <ConceptBadge key={ci} name={c.name} explanation={c.oneLineExplanation} size="md" />
                    ))}
                  </div>
                )}

                {/* Evidence — reuse the Research renderer (Evidence +
                    CommentableCode). The section index doubles as findingIndex:
                    a debrief has no findings, so the namespace is its own. */}
                {section.evidence != null &&
                  renderEvidence(section.evidence, artifact.id, i, comments, writeLocked)}

                {/* Drill-in links to the underlying artifacts. */}
                {(changeset || refs.length > 0) && (
                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                    <span className="text-2xs text-text-muted">Drill in:</span>
                    {changeset && <ArtifactRefLink reference={changeset} />}
                    {refs.map(({ id, ref }) => <ArtifactRefLink key={id} reference={ref} />)}
                  </div>
                )}
                {changeset && "target" in changeset && plan && !secondPlan && (
                  <PlanPathComparison plan={plan} changeset={changeset.target} />
                )}

                <BlockGrain
                  artifactId={artifact.id}
                  sectionId={sectionId}
                  label={section.title || `section ${i + 1}`}
                  comments={grain}
                  readOnly={writeLocked}
                />
              </section>
            );
          })}
        </div>
      )}

      {/* Decisions I made on my own — the accountability block, visually
          distinct (amber, the "look here" tone). #193 E2 — per-item grain
          (`debrief:decisions:<i>`) so pushback anchors to the specific call. */}
      {decisionsMade.length > 0 && (
        <section
          data-comment-anchor="debrief:decisions"
          className="bg-surface-secondary rounded-lg border border-white/[0.06] p-3.5 space-y-2"
        >
          <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">Calls I made on my own</h3>
          <p className="text-2xs text-text-muted -mt-1">
            Decisions I took without checking with you first — push back if any of these are wrong.
          </p>
          <div className="space-y-2">
            {decisionsMade.map((d, i) => (
              <div
                key={i}
                data-testid="debrief-decision"
                className="rounded-md border-l-2 border-accent-amber bg-accent-amber-dim/20 p-2.5 space-y-1"
              >
                <div className="text-xs font-medium text-text-primary">{d.what}</div>
                <div className="text-2xs text-text-secondary">
                  <span className="text-text-muted">Why: </span>
                  {d.why}
                </div>
                {d.alternative && (
                  <div className="text-2xs text-text-secondary">
                    <span className="text-text-muted">Alternative I considered: </span>
                    {d.alternative}
                  </div>
                )}
                <BlockGrain
                  artifactId={artifact.id}
                  sectionId={`debrief:decisions:${i}`}
                  label={d.what || `decision ${i + 1}`}
                  comments={comments}
                  readOnly={writeLocked}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Needs your eyes — the ACTION layer. S2 (round-14) moved this BELOW the
          comprehension flow (summary → diagrams → walk → decisions) so a reader
          understanding-to-learn isn't handed an action queue first — but it stays
          visually prominent (accent-blue, its own bordered lane) and reachable in
          one click from the top jump-pill, so a reader reviewing-to-act is served
          too. Each item carries its OWN per-item grain
          (`debrief:needs-your-eyes:<i>`) so a comment anchors to the specific
          flagged item, not the whole lane. */}
      {needsYourEyes.length > 0 && (
        <section
          id={needsEyesSectionId}
          data-comment-anchor="debrief:needs-your-eyes"
          className="bg-surface-secondary rounded-lg border border-accent-blue/25 p-3.5 space-y-2 scroll-mt-2"
        >
          <h3 className="text-xs font-semibold text-accent-blue uppercase tracking-wide">Needs your eyes</h3>
          <ol className="space-y-2 list-none">
            {needsYourEyes.map((item, i) => {
              const reference = item.artifactRef ? referenceFor(item.artifactRef) : undefined;
              // Preserve the citation in prose when unavailable. The explain
              // request then scopes to the debrief item rather than that ID.
              const why = reference && "reason" in reference
                ? `${item.why} This item cites ${reference.id} (${reference.reason}).`.trim()
                : item.why;
              return (
                <li
                  key={i}
                  data-testid="debrief-needs-eyes"
                  className="rounded-md border-l-2 border-accent-blue bg-accent-blue-dim/15 p-2.5 space-y-1"
                >
                  <div className="flex items-start gap-2">
                    <span className="text-2xs font-bold text-accent-blue mt-0.5 shrink-0">{i + 1}</span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="text-xs font-medium text-text-primary">{item.what}</div>
                      <div className="text-2xs text-text-secondary">
                        <span className="text-text-muted">Why: </span>
                        {item.why}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {reference && <ArtifactRefLink reference={reference} label="Open to review →" />}
                        {!writeLocked && <WalkMeThroughButton
                          target={{
                            ownerSessionId: artifact.sessionId,
                            kind: "needs-eyes",
                            what: item.what,
                            why,
                            artifactRef: reference && "target" in reference ? reference.target.id : undefined,
                            artifactId: artifact.id,
                            itemRef: `debrief:needs-your-eyes:${i}`,
                          }}
                        />}
                      </div>
                      <BlockGrain
                        artifactId={artifact.id}
                        sectionId={`debrief:needs-your-eyes:${i}`}
                        label={item.what || `needs-your-eyes item ${i + 1}`}
                        comments={comments}
                        readOnly={writeLocked}
                      />
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {/* Deferred — what I left undone + why. #193 E2 — per-item grain
          (`debrief:deferred:<i>`) so a "actually, do this now" anchors to the
          specific item. */}
      {deferred.length > 0 && (
        <section
          data-comment-anchor="debrief:deferred"
          className="bg-surface-secondary rounded-lg border border-white/[0.06] p-3.5 space-y-2"
        >
          <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">Left for later</h3>
          <ul className="space-y-2">
            {deferred.map((d, i) => (
              <li key={i} data-testid="debrief-deferred" className="text-xs text-text-secondary space-y-1">
                <div className="flex items-start gap-2">
                  <span className="text-text-muted mt-0.5 shrink-0" aria-hidden="true">•</span>
                  <span>
                    <span className="font-medium text-text-primary">{d.what}</span>
                    <span className="text-text-muted"> — {d.why}</span>
                  </span>
                </div>
                <div className="pl-4">
                  <BlockGrain
                    artifactId={artifact.id}
                    sectionId={`debrief:deferred:${i}`}
                    label={d.what || `deferred item ${i + 1}`}
                    comments={comments}
                    readOnly={writeLocked}
                  />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Open questions — MY questions for YOU. Reuse the shared
          OpenQuestionSection (spec/plan/research host it identically), so each
          answer rides the questionIndex comment lane the server delivery already
          resolves against content.openQuestions. */}
      {openQuestions.length > 0 && (
        <div className="space-y-2" data-testid="debrief-open-questions">
          <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">
            Open questions ({openQuestions.length})
          </h3>
          <p className="text-2xs text-text-muted -mt-1">
            Things I'd like your call on — answer any inline.
          </p>
          <div className="space-y-1.5">
            {openQuestions.map((q, i) => (
              <OpenQuestionSection key={i} artifactId={artifact.id} question={q} index={i} readOnly={writeLocked} />
            ))}
          </div>
        </div>
      )}

      <EarlierThreads artifactId={artifact.id} threads={earlier} />

      {/* Ask-anything thread — questions post with intent:"question" (the
          question-priority lane) via CommentThread's secondary submit.
          #193 E2 (M2) — this IS the debrief's artifact-level comment surface:
          ArtifactPanel folds its separate "Comments" thread away for this type,
          so there's ONE conversational composer. A heavier top border visually
          separates the conversation from the verdict bar below. */}
      <div className="pt-3 border-t-2 border-accent-violet/20 space-y-2" data-testid="debrief-ask-anything">
        <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">
          Ask me anything
        </h3>
        <p className="text-2xs text-text-muted">
          {writeLocked
            ? "This debrief is read-only — the earlier conversation is preserved below."
            : "Anything unclear about what I did? Ask — I'll answer on my next turn."}
        </p>
        <CommentThread
          artifactId={artifact.id}
          comments={comments.filter(
            (c) =>
              c.target.sectionId == null &&
              c.target.lineStart == null &&
              c.target.findingIndex == null,
          )}
          target={{ artifactId: artifact.id }}
          placeholder="Comment on this debrief, or ask a question…"
          submitLabel="Comment"
          textareaLabel="Comment on this debrief"
          secondarySubmitLabel="Ask"
          secondarySubmitTitle="Ask the agent a question about this debrief"
          readOnly={writeLocked}
          roomy
        />
      </div>

      {/* Optional receipt — Got it / Request changes / Reject. #193 E2 (coverage M2)
          — a rejected debrief means "redo this digest", NOT "never do it this
          way again": it's an account of finished work, not a proposed approach.
          So `suppressRejectConcept` de-fangs Reject — no "name the pattern"
          cross-project ledger capture (the server guards this authoritatively
          too). Reading is informational; correction remains available. */}
      {/* #470 — system section from the artifacts' own stamps; the agent's
          debrief content can't suppress it. */}
      <AllowedOnceSection sessionId={artifact.sessionId} />

      <ArtifactStatusActions artifact={artifact} suppressRejectConcept informationalReport />
    </div>
  );
}
