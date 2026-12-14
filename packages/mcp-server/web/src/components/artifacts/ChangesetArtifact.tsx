import { captureNavigationOwnership, advanceOwnedNavigation } from "../../stores/artifact";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Artifact, Comment, ChangesetFile, ChangesetSource } from "@deeppairing/shared";
import {
  coerceChangesetContent,
  composeSendBackFeedback,
  deriveChangesetDisposition,
  isNotShippedStatus,
  type ChangesetDisposition,
} from "@deeppairing/shared";
import { useArtifactStore } from "../../stores/artifact";
import { useReplayStore } from "../../stores/replay";
import { useConnectionStore } from "../../stores/connection";
import { isStandaloneSessionId } from "../../lib/standaloneSession";
import { useOverlayStore } from "../../stores/overlay";
import { useChainComments } from "../../hooks/useChainComments";
import { useOfflineReason } from "../../hooks/useOfflineReason";
import { ApproveCountdown } from "./ApproveCountdown";
import { useConfirmCountdown } from "../../hooks/useConfirmCountdown";
import { resolveChangesetKey, type ChangesetIntent } from "../../lib/changesetKeymap";
import { reviewLifecycle } from "../../lib/reviewLifecycle";
import {
  computeFileFindingOverlay,
  sessionFindingsArtifacts,
  describeFileFindingOverlay,
  type FileFindingOverlay,
  type FileFindingRef,
  type OverlaySeverity,
} from "../../lib/findingFileOverlay";
import {
  summarizeOpenSuggestions,
  describeOpenStates,
  openSuggestionsConfirmLabel,
} from "../../lib/openSuggestions";
import { OpenInEditorLink } from "../OpenInEditor";
import { ArtifactVisuals } from "../ArtifactVisuals";
import { LineGutter, LineComposer, type LineMode } from "../LineComments";
import { SuggestionLineFeedback } from "../SuggestionLineFeedback";
import { WalkMeThroughButton, hunkLineRange } from "../WalkMeThrough";

/**
 * #171 / #175 — ChangesetArtifact: a change spanning 2+ files reviewed as ONE
 * unit, refined per the #175 approve-ergonomics mockup.
 *
 * Each file carries a DISPOSITION — "Looks right" (✓) or "Needs changes" (↻,
 * captures a reason) — shown as a chip in the rail. The whole-changeset action
 * DERIVES from the file states: all look-right → Approve; any flagged → Send
 * back N (only the flagged files, with their reasons, via the existing
 * revise/status machinery → the agent redrafts to v2). An "Approve all N files"
 * fast path is one click for the confident glance; the file-by-file path stays.
 *
 * Keyboard-first (routed through the ONE central keymap, lib/changesetKeymap.ts,
 * live only while the changeset is focused): a=looks-right+advance, r=needs-
 * changes (focus reason), j/k=next/prev file, ⏎=fire the derived action
 * (a no-op on an untouched changeset, #642 item 1; the next unreviewed file
 * while some are still unreviewed, #656 item 3; the derived action once all are marked),
 * ⇧⏎=approve-all. Reaching all-look-right ARMS the same confirm-countdown the
 * single-artifact approve uses (never a silent hard-commit). Terminal actions
 * auto-advance in the canonical Decide order — send-back
 * advances AFTER its feedback posts so it never yanks focus out of a textarea.
 */

/** #186 — the side-qualified bucket key for a changeset line comment. old-26 and
 *  new-26 are different lines in one file, so their comments must never share a
 *  bucket. Kept in ONE place so bucketing, lookup, and the composer agree. */
function sideLineKey(side: "old" | "new", line: number): string {
  return `${side}:${line}`;
}

// F2 (#202) — the changeset's former local `ChangesetLineFeedback` now shares
// the extracted `SuggestionLineFeedback` with CodeChangeArtifact; the only
// changeset-specific input, the del-side (#186) `side`, is a prop there. Render
// is byte-identical.

const changeMark: Record<ChangesetFile["changeType"], { letter: string; cls: string; label: string }> = {
  modified: { letter: "M", cls: "text-accent-amber", label: "modified" },
  added: { letter: "A", cls: "text-accent-green", label: "added" },
  deleted: { letter: "D", cls: "text-accent-red", label: "deleted" },
};

/**
 * P2 review F3 — the file path in the one-row header, WITHOUT losing the
 * filename. A plain `truncate` ellipsizes from the right, so P2's single-row fix
 * turned a deep path into "packages/mcp-server/src…" — the file actually being
 * reviewed became invisible without hovering. Split the path: the DIRECTORY
 * ellipsizes (it is the disposable half), the BASENAME never shrinks.
 */
function FilePathLabel({
  path,
  testId = "changeset-file",
  baseClassName = "text-text-primary",
  dirClassName = "text-text-muted",
  tight = false,
}: {
  path: string;
  /**
   * Q4 — testid stem, so the CHANGED FILES rail rows can carry the same
   * structure without colliding with the header's `getByTestId` pins (one
   * file renders BOTH a rail row and a header; a shared stem would make every
   * existing single-element query throw "found multiple elements").
   */
  testId?: string;
  /** Basename emphasis — the rail rows bold it against the dimmed directory. */
  baseClassName?: string;
  /**
   * Q4 — the DIRECTORY's dim. Default `text-text-muted` is AA on every surface
   * this label renders on EXCEPT `surface-active`, where dark measures 4.16:1
   * (the a11y suite has carried a note about that pairing for exactly this
   * reason). The rail's SELECTED row is `bg-surface-active`, so it passes
   * `text-text-secondary` instead — still a clear step down from the bold
   * basename, and 7.29:1.
   */
  dirClassName?: string;
  /**
   * Q4 — the 240px CHANGED FILES rail, where even a bare basename can be wider
   * than the space left after the change mark, the stat bar and the disposition
   * chip (`check-feedback-delivery.ts` is ~180px of 11.5px mono; the row leaves
   * ~85px). A hard `shrink-0` basename there doesn't shrink — it OVERFLOWS,
   * painting the filename straight over the stats. So in tight mode both halves
   * can shrink, but the directory is weighted ~1000× so it collapses to nothing
   * FIRST and the basename only starts losing characters once the directory is
   * gone. Worst case reads "check-feedback-deliv…" instead of "packages/mc…" —
   * still the half that identifies the file. The one-row HEADER (roomy, and
   * pinned since P2) keeps the never-shrink basename.
   */
  tight?: boolean;
}) {
  const cut = path.lastIndexOf("/");
  const dir = cut >= 0 ? path.slice(0, cut + 1) : "";
  const base = cut >= 0 ? path.slice(cut + 1) : path;
  /**
   * R2 — the index.ts×N degenerate case. Q4 made the DIRECTORY the disposable
   * half, which is right when basenames differ — but a rail of
   * `src/http/index.ts`, `src/store/index.ts` and `web/index.ts` under a shared
   * prefix is three identical labels once the directory collapses,
   * and the picker exists precisely to tell rows apart. The disambiguating
   * token is the IMMEDIATE PARENT (`http/`, `store/`, `web/`), which is also
   * the cheapest one — while the ancestors it shares with every sibling row are
   * the expensive, uninformative half.
   *
   * So in tight mode the directory splits in two: ancestors collapse first
   * (flexShrink 1000, as before), the parent segment is 250× more reluctant
   * (4), and the basename never gives up characters until both are gone (1).
   * The one-row HEADER is roomy and pinned since P2 — it keeps the single
   * undivided directory span.
   */
  const parentCut = tight && dir.length > 1 ? dir.lastIndexOf("/", dir.length - 2) : -1;
  const ancestors = parentCut >= 0 ? dir.slice(0, parentCut + 1) : "";
  const parentDir = parentCut >= 0 ? dir.slice(parentCut + 1) : dir;
  return (
    <span className="flex min-w-0 items-baseline" title={path} data-testid={`${testId}-path`}>
      {dir && tight && (
        // Rendered even when empty (a one-segment directory) so the ancestors
        // span is ALWAYS the first flex item — the collapse-order invariant the
        // Q4 tests measure stays a property of position, not of path depth.
        <span
          className={`min-w-0 truncate ${dirClassName}`}
          style={{ flexShrink: 1000 }}
          data-testid={`${testId}-ancestors`}
        >
          {ancestors}
        </span>
      )}
      {dir && (
        <span
          className={`min-w-0 truncate ${dirClassName}`}
          style={tight ? { flexShrink: 4 } : undefined}
          data-testid={`${testId}-dir`}
        >
          {tight ? parentDir : dir}
        </span>
      )}
      <span
        className={`${tight ? "min-w-0 truncate" : "shrink-0"} ${baseClassName}`}
        style={tight ? { flexShrink: 1 } : undefined}
        data-testid={`${testId}-basename`}
      >
        {base}
      </span>
    </span>
  );
}

/** Derive a file's add/del tally from its hunks when the agent didn't supply
 *  `stats` (all new fields optional). */
function fileStats(file: ChangesetFile): { additions: number; deletions: number } {
  if (file.stats) return file.stats;
  let additions = 0;
  let deletions = 0;
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") additions++;
      else if (l.kind === "del") deletions++;
    }
  }
  return { additions, deletions };
}

/**
 * X3 — a GENUINELY all-added file: created new (`changeType: "added"`) with ZERO
 * deletions. A wholesale rewrite arrives as `modified` carrying del lines, and a
 * mostly-new file with a few deletions has `deletions > 0`, so neither trips
 * this. Used to calm the uniform green add-fill (which carries no signal when
 * EVERY line is green) into a single left-edge rule + a "New file" header pill,
 * while keeping the per-line `+` gutter marker (GitHub's marker-not-fill read).
 */
function isAllAdded(file: ChangesetFile): boolean {
  return file.changeType === "added" && fileStats(file).deletions === 0;
}

/** X3 — the "New file · +N" header pill: the concentrated "this is new" signal,
 *  sat next to the per-file stats so an all-added file reads as new at a glance
 *  without the wall of green fill.
 *
 *  Hygiene (review round): the pill is NEUTRAL, not green. On an all-added file
 *  the header already carries the green `A` change-mark AND (during review) the
 *  green "✓ Looks right" verdict — several greens all restating "this is new".
 *  A green pill was a third. Since `isAllAdded ⊂ changeType==="added"`, the `A`
 *  mark and this pill ALWAYS co-occur, so the pill's job is the diffstat count,
 *  not a second "new/added" color-signal. Text goes `text-text-secondary`;
 *  only the `+N` count stays green (the universal diffstat convention), leaving
 *  GREEN reserved for the verdict so the one green that should win, wins. */
function NewFilePill({ additions }: { additions: number }) {
  return (
    <span
      data-testid="new-file-pill"
      className="inline-flex items-center shrink-0 text-2xs font-semibold text-text-secondary bg-surface-secondary rounded px-1.5 py-0.5 whitespace-nowrap"
      title="This file is entirely new — every line is an addition"
    >
      New file · <span className="text-accent-green">+{additions}</span>
    </span>
  );
}

/**
 * X2 — the DERIVED large-PR split advisory. A change too large for one changeset
 * is split by the agent across multiple `present_changeset` calls at feature
 * boundaries (its own output budget); each part carries the SAME `featureId`.
 * This reads the session's LIVE changesets sharing that feature and returns
 * "this is part N of M of <feature>", ordered by createdAt — a read-model over
 * data that already exists (no new schema field, reusing the optional
 * `featureId` + the artifact list the component already holds).
 *
 * ADVISORY only: the returned info feeds a chip, never a gate — each part still
 * approves on its own. Degrades to null when the feature tag is absent or this
 * is the only live part. Superseded/revised predecessors (the parentId chain)
 * are dropped so a revised part is counted ONCE, not double. Scoped to the
 * current session (the common case for one PR); the Features modal stays the
 * cross-session view.
 */
function changesetSplitInfo(
  artifact: Artifact,
  allArtifacts: Artifact[],
): { feature: string; index: number; total: number } | null {
  const feature = artifact.featureId?.trim();
  if (!feature) return null;
  const parts = allArtifacts
    .filter(
      (a) =>
        a.type === "changeset" &&
        a.sessionId === artifact.sessionId &&
        a.featureId?.trim() === feature &&
        // Live = not a closed-with-successor predecessor. isNotShippedStatus
        // covers superseded/retracted/rejected/obsolete; `revised` is the other
        // parentId-chain predecessor, excluded here so v1→v2 counts as one part.
        !isNotShippedStatus(a.status) &&
        a.status !== "revised",
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (parts.length < 2) return null;
  const index = parts.findIndex((a) => a.id === artifact.id);
  // index -1 → this artifact itself is a superseded/revised part being viewed in
  // history: still show feature membership, just without a brittle ordinal.
  return { feature, index: index >= 0 ? index + 1 : 0, total: parts.length };
}

/** A 5-segment diffstat bar, proportionally green (adds) / red (dels). */
function StatBar({ additions, deletions }: { additions: number; deletions: number }) {
  const total = additions + deletions;
  const segs = 5;
  const green = total === 0 ? 0 : Math.round((additions / total) * segs);
  const red = total === 0 ? 0 : Math.min(segs - green, Math.ceil((deletions / total) * segs));
  const cells: ("g" | "r" | "")[] = [];
  for (let i = 0; i < segs; i++) cells.push(i < green ? "g" : i < green + red ? "r" : "");
  return (
    <span className="inline-flex gap-px shrink-0" aria-hidden>
      {cells.map((c, i) => (
        <i
          key={i}
          className={`w-[5px] h-2 rounded-[1px] inline-block ${
            c === "g" ? "bg-accent-green" : c === "r" ? "bg-accent-red" : "bg-border-default"
          }`}
        />
      ))}
    </span>
  );
}

/** The rail chip for a file's derived disposition. */
function DispChip({ disposition }: { disposition: ChangesetDisposition }) {
  if (disposition === "reviewed") {
    return (
      <span className="shrink-0 text-2xs font-bold font-sans rounded-full px-1.5 py-0.5 text-accent-green bg-accent-green-dim" title="Looks right">
        ✓ ok
      </span>
    );
  }
  if (disposition === "needs_changes") {
    return (
      <span className="shrink-0 text-2xs font-bold font-sans rounded-full px-1.5 py-0.5 text-accent-amber bg-accent-amber-dim" title="Needs changes">
        ↻ changes
      </span>
    );
  }
  return (
    // #187 — muted on bg-surface-active is 4.16:1 (below AA); surface-elevated
    // clears AA for muted text (same combo as the decision "Not chosen" chip).
    // Surfaced by the approved-changeset a11y scan, where every file reads
    // "pending" (no persisted reviewState), so the chip is on screen for real.
    //
    // R2 — the word is gone. "— review" is the DEFAULT state of every row, so
    // it printed the same 58px of non-information on every file while the 240px
    // rail's label was fighting for 88px — round 13 measured it eating a
    // quarter of the row that the disambiguating directory segment needed. The
    // ✓/↻ chips still carry words because they report something that HAPPENED;
    // "not yet" is carried by the dash, the tooltip, and an sr-only noun (a
    // bare "—" would announce as "dash" or as nothing at all).
    <span className="shrink-0 text-2xs font-bold font-sans rounded-full px-1 py-0.5 text-text-muted bg-surface-elevated" title="Not reviewed yet">
      <span aria-hidden="true">—</span>
      <span className="sr-only">not reviewed yet</span>
    </span>
  );
}

/**
 * U1 (round-15) — THE WHERE-OVERLAY badge on a changed-file rail row.
 *
 * The derived join (lib/findingFileOverlay) pins the session's open findings
 * onto the file they anchor to; this renders that as a quiet, right-aligned
 * badge — a severity dot + the finding count — so a reviewer dispositioning
 * files sees "where the risk lives" without cross-referencing three surfaces in
 * their head. It's a real <button> (a SIBLING of the file-select button, never
 * nested inside it) so a click can jump to the finding without a nested-
 * interactive a11y violation; the severity is spelled out in the accessible
 * name so the signal is never carried by color alone.
 */
const overlaySevBadge: Record<OverlaySeverity, string> = {
  // Mirrors ResearchArtifact.severityStyles (AA-verified pairings) so the file
  // rail and the findings list speak the same severity language.
  info: "bg-surface-elevated text-text-muted",
  low: "bg-accent-green-dim text-accent-green",
  medium: "bg-accent-amber-dim text-accent-amber",
  high: "bg-accent-red-dim text-accent-red",
  critical: "bg-accent-red text-text-inverse",
};
const overlaySevDot: Record<OverlaySeverity, string> = {
  info: "bg-text-muted",
  low: "bg-accent-green",
  medium: "bg-accent-amber",
  high: "bg-accent-red",
  critical: "bg-text-inverse",
};

function FileFindingBadge({
  overlay,
  onJump,
}: {
  overlay: FileFindingOverlay;
  onJump: (ref: FileFindingRef | undefined) => void;
}) {
  const label = describeFileFindingOverlay(overlay);
  return (
    <button
      type="button"
      data-testid="finding-overlay-badge"
      // refs are highest-severity-first, so a click lands on the scariest one.
      onClick={() => onJump(overlay.refs[0])}
      aria-label={label}
      title={label}
      className={`shrink-0 self-center mr-2 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-2xs font-bold font-sans hover:opacity-80 focus:outline-none focus:ring-1 focus:ring-border-focus ${overlaySevBadge[overlay.maxSeverity]}`}
    >
      <span aria-hidden="true" className={`inline-block w-1.5 h-1.5 rounded-full ${overlaySevDot[overlay.maxSeverity]}`} />
      {overlay.count}
    </button>
  );
}

/**
 * Q6 (#232) — the EXTERNAL-REVIEW banner.
 *
 * A changeset normally means "the agent wrote this and it is waiting on your
 * yes to land". With `reviewIntent: "external"` it means the opposite: this is
 * a colleague's GitHub PR, pulled onto the rich surface so you can actually
 * READ it — per-hunk comments, walk-me-through, findings anchored to real
 * lines. Same controls, different stakes, and nothing on screen said so.
 *
 * The verdict buttons deliberately keep their labels ("Approve", "Send back").
 * Renaming them per-intent would fork the keymap, the derived-disposition
 * copy, the send-back composer and every test that reads them, to fix a problem
 * that is really one of CONTEXT, not vocabulary — "approve" is exactly the word
 * GitHub uses for a review verdict too. So the semantics live here, once, in a
 * sentence stated before you touch anything: your verdicts stay local until you
 * post them.
 *
 * Q4 SEAM: this is an ARTIFACT-LEVEL banner. It sits above the summary strip
 * and touches none of the per-file header / picker internals (path truncation,
 * stats, actions) that the round-11 UX rider owns.
 */
function ExternalReviewBanner({ source }: { source?: ChangesetSource }) {
  // `source` is optional on the schema, so every field here degrades: no
  // number → "this PR", no url → plain text (never a dead link), no author →
  // no " by " dangle. The one thing that must ALWAYS render is the semantics
  // sentence — that is the whole reason the banner exists.
  const num = typeof source?.number === "number" ? `#${source.number}` : null;
  const who = source?.author ? ` by ${source.author}` : "";
  const label = num ?? "this PR";
  return (
    <div
      data-testid="external-review-banner"
      className="flex items-baseline gap-x-2 gap-y-1 flex-wrap px-3 py-2 rounded border border-accent-blue-dim bg-accent-blue-dim text-xs text-accent-blue"
      role="note"
      aria-label="External PR review"
    >
      <span className="font-semibold shrink-0">External PR review</span>
      <span aria-hidden="true" className="opacity-60">·</span>
      <span>
        {source?.url ? (
          <a
            href={source.url}
            target="_blank"
            rel="noreferrer noopener"
            className="underline underline-offset-2 font-semibold hover:opacity-80"
          >
            {label}
          </a>
        ) : (
          <span className="font-semibold">{label}</span>
        )}
        {who}
        {source?.headRef && source?.baseRef ? (
          /* R2 (contrast) — `opacity-80` measured 3.90:1 dark / 3.39:1 light
             for accent-blue on accent-blue-dim. The dim was already carrying
             the "quieter" job; the alpha only pushed a passing 5.26/4.83 pair
             under AA. Differentiation now comes from font-mono + text-2xs. */
          <span className="font-mono text-2xs"> ({source.headRef} → {source.baseRef})</span>
        ) : null}
        {source?.headSha ? (
          <span className="font-mono text-2xs"> (reviewed {source.headSha.slice(0, 12)})</span>
        ) : null}
      </span>
      <span aria-hidden="true" className="opacity-60">·</span>
      {/* R2 (contrast) — `opacity-90` measured 4.54:1 dark / 4.05:1 light; the
          light theme failed AA outright. This is the ONE sentence the banner
          exists to state, so it gets the solid token: 5.26 / 4.83. */}
      <span>your verdicts stay local until you post them</span>
    </div>
  );
}

export function ChangesetArtifact({ artifact }: { artifact: Artifact }) {
  const content = useMemo(() => coerceChangesetContent(artifact.content), [artifact.content]);
  const files = content.files;
  const reviewState = useMemo(() => content.reviewState ?? {}, [content]);
  const reviewReasons = useMemo(() => content.reviewReasons ?? {}, [content]);

  const setChangesetFileReview = useArtifactStore((s) => s.setChangesetFileReview);
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  // #465 (state G rule 1) — approve / send back / reject / dismiss disable while disconnected.
  const offline = useOfflineReason();
  const selectedArtifactId = useArtifactStore((s) => s.selectedArtifactId);
  const replayActive = useReplayStore((s) => s.active);
  const explanationHint = useConnectionStore((s) => {
    if (s.sessionId === artifact.sessionId) return null;
    const canSwitch = !isStandaloneSessionId(artifact.sessionId) &&
      s.activeSessions.some((session) => session.sessionId === artifact.sessionId && !session.reviewState);
    if (canSwitch) return "switch";
    return s.sessionId ? "unavailable" : null;
  });
  // #187 — the single `interactive` gate split in two, so late COMMENTING can be
  // unlocked on a closed changeset WITHOUT reopening its review.
  //   reviewActive     — the OPEN review: per-file Looks-right/Needs-changes, the
  //                      derived Approve/Send-back bar, the review keyboard keys,
  //                      and Suggest-edit. Draft only.
  //   commentsUnlocked — line gutters / composers / threads (incl. #186's del
  //                      side). Draft OR approved (isLateCommentableStatus): an
  //                      approved changeset keeps its review-closed visual state
  //                      but accepts late follow-up comments as NEW INPUT.
  // REPLAY locks BOTH (replayActive is an unconditional freeze, unchanged).
  // #189 — the tuple is derived from ONE shared write-axis helper now
  // (reviewLifecycle). Behavior is byte-identical to the inline booleans:
  //   review    → reviewActive + commentsUnlocked        (draft, live)
  //   follow_up → commentsUnlocked only                  (late-commentable, live)
  //   frozen    → neither                                (replay)
  //   closed    → neither                                (terminal, live)
  const lifecycle = reviewLifecycle(artifact.status, replayActive);
  const reviewActive = lifecycle === "review";
  const commentsUnlocked = lifecycle === "review" || lifecycle === "follow_up";
  // True only in the late lane (commenting on, review off) — drives the honesty
  // marker + the withholding of Suggest-edit in the composer.
  const followUpLane = lifecycle === "follow_up";
  const isFocused = selectedArtifactId === artifact.id;

  const [activeIdx, setActiveIdx] = useState(0);
  const clampedIdx = Math.min(activeIdx, Math.max(0, files.length - 1));
  const activeFile = files[clampedIdx];

  // "Review all" — stack every file's diff in one scroll (vs. file-by-file rail nav).
  const [reviewAll, setReviewAll] = useState(false);

  // Comments across the version chain (v1 comments render on v2).
  const allComments = useChainComments(artifact.id);

  // H1/M1 (#202) — open (pending/countered) suggestions on this changeset, and
  // per-file counts. Drives the approve gate (the FINALIZING approve refuses to
  // silently abandon the human's own proposal), the per-file "Looks right"
  // confirm, and the amber file-rail badges.
  const openSug = useMemo(() => summarizeOpenSuggestions(allComments), [allComments]);
  const openSugRef = useRef(openSug);
  openSugRef.current = openSug;

  // Cross-file threads: a comment carrying 2+ anchors binds locations across files.
  const crossFileComments = useMemo(
    () => allComments.filter((c) => Array.isArray(c.target.anchors) && c.target.anchors.length >= 2),
    [allComments],
  );

  // #186 — a changeset line comment anchors to a (side, line) pair, NOT a bare
  // line number: old-26 (a removed line) and new-26 (its replacement) are
  // DIFFERENT lines in the same file. Bucket by a side-qualified key so their
  // comments never merge. A legacy comment with no `side` reads as "new", so it
  // buckets exactly where it did before this change.
  const commentsByFileLine = useMemo(() => {
    const out: Record<string, Record<string, Comment[]>> = {};
    for (const c of allComments) {
      const t = c.target;
      if (!t.filePath || t.lineStart == null) continue;
      const side: "old" | "new" = t.side === "old" ? "old" : "new";
      const start = Math.max(0, Math.floor(Number(t.lineStart)));
      const end = t.lineEnd == null ? start : Math.max(start, Math.floor(Number(t.lineEnd)));
      const safeEnd = Math.min(end, start + 200);
      const byLine = (out[t.filePath] ??= {});
      for (let line = start; line <= safeEnd; line++) {
        (byLine[sideLineKey(side, line)] ??= []).push(c);
      }
    }
    return out;
  }, [allComments]);

  // Cross-file anchor chips keyed by path → (side, line). Cross-file anchors
  // carry no side, so they read as "new" — they never collide with an old-side
  // (removed-line) comment on the same number.
  const crossFileByFileLine = useMemo(() => {
    const out: Record<string, Record<string, Comment[]>> = {};
    for (const c of crossFileComments) {
      for (const a of c.target.anchors ?? []) {
        if (!a.filePath) continue;
        const line = Math.floor(Number(a.lineStart));
        if (!Number.isFinite(line)) continue;
        const byLine = (out[a.filePath] ??= {});
        (byLine[sideLineKey("new", line)] ??= []).push(c);
      }
    }
    return out;
  }, [crossFileComments]);

  // Per-file "open comment" counts (any line comment on that file).
  const commentCountByFile = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of allComments) {
      const fp = c.target.filePath;
      if (fp && c.target.lineStart != null) counts[fp] = (counts[fp] ?? 0) + 1;
    }
    return counts;
  }, [allComments]);

  // U1 (round-15) — THE WHERE-OVERLAY. A DERIVED read-model, zero agent burden:
  // cross-reference the session's open findings (present_findings → "research"
  // artifacts) against the files THIS changeset touches, so each file's rail row
  // can badge "N findings (M high) live here". Reads only data that already
  // exists (finding.evidence[].filePath × changeset.files) — no new schema
  // field, no new agent instruction. Robust to U2 relaxing filePath to optional:
  // a locator-only / filePath-less evidence item simply badges nothing.
  const allArtifacts = useArtifactStore((s) => s.artifacts);
  const findingOverlayByFile = useMemo(
    () => computeFileFindingOverlay(files, sessionFindingsArtifacts(allArtifacts, artifact.sessionId)),
    [files, allArtifacts, artifact.sessionId],
  );
  // X2 — the derived large-PR split advisory (see changesetSplitInfo). Reads the
  // same session artifact list; null when this isn't a tagged multi-part split.
  const splitInfo = useMemo(() => changesetSplitInfo(artifact, allArtifacts), [artifact, allArtifacts]);
  // Jump to a pinned finding — reuse the rail's own `dp:focus-artifact` +
  // `finding:${i}` anchor dispatch (App.tsx selects the research artifact and
  // scrolls the finding into view). No new navigation machinery.
  const jumpToFinding = useCallback((ref: FileFindingRef | undefined) => {
    if (!ref) return;
    window.dispatchEvent(
      new CustomEvent("dp:focus-artifact", {
        detail: { artifactId: ref.artifactId, anchorKey: `finding:${ref.findingIndex}` },
      }),
    );
  }, []);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      const s = fileStats(f);
      additions += s.additions;
      deletions += s.deletions;
    }
    return { additions, deletions };
  }, [files]);

  // --- Derived dispositions + whole-changeset action -----------------------
  const dispositions = useMemo(
    () => files.map((f) => deriveChangesetDisposition(reviewState, f.path)),
    [files, reviewState],
  );
  const lookRightCount = dispositions.filter((d) => d === "reviewed").length;
  const flaggedFiles = files.filter((_, i) => dispositions[i] === "needs_changes");
  const flaggedCount = flaggedFiles.length;
  const pendingCount = dispositions.filter((d) => d === "pending").length;
  const allLookRight = files.length > 0 && flaggedCount === 0 && pendingCount === 0;
  const anyFlagged = flaggedCount > 0;
  /** The derived primary action: send-back (any flagged) > approve (all look
   *  right) > approve-all fast path (fresh / partial, nothing flagged). */
  const derived: "sendBack" | "approve" | "approveAll" = anyFlagged
    ? "sendBack"
    : allLookRight
      ? "approve"
      : "approveAll";

  // One open line-comment composer at a time, keyed by (path, line, side) — the
  // side is what lets a removed line (old-26) and its replacement (new-26) each
  // open their OWN composer instead of one stealing the other's row (#186).
  const [activeAnchor, setActiveAnchor] = useState<{ path: string; line: number; side: "old" | "new" } | null>(null);
  const [mode, setMode] = useState<LineMode>("comment");

  // Local needs-changes reason drafts (persisted to content.reviewReasons on blur
  // / on send-back). Seeded from persisted reasons when a file gets flagged.
  const [reasonDrafts, setReasonDrafts] = useState<Record<string, string>>({});

  // Reject composer (whole-changeset — records the rejected APPROACH in the ledger).
  const [showReject, setShowReject] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [rejectConcept, setRejectConcept] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // H1 (#202) — the open-suggestion approve gates.
  //   approveConfirm       — the whole-changeset "N suggestions still open …
  //                          approve anyway?" inline confirm (lists the files).
  //   lookRightConfirmPath — the per-file "Looks right" confirm, scoped to that
  //                          file's open-suggestion count (one file at a time).
  const [approveConfirm, setApproveConfirm] = useState(false);
  const [lookRightConfirmPath, setLookRightConfirmPath] = useState<string | null>(null);

  const reasonBoxRef = useRef<HTMLTextAreaElement>(null);

  // --- Auto-advance to the next pending artifact after a terminal action ----
  // --- The confirm-countdown that guards approve (never a silent commit) ----
  const runWhole = useCallback(
    async (
      status: "approved" | "revised" | "rejected",
      overrideFeedback?: string,
      opts?: { bypassSuggestionGate?: boolean },
    ) => {
      if (submitting || offline) return; // #465 — keyboard paths too
      // H1 (#202) — the single choke point for EVERY approve path (button,
      // approve-all, the rising-edge countdown, the keyboard ⏎). With the
      // human's own suggestions still open, surface the confirm instead of
      // committing — never a silent abandon. "Approve anyway" passes the bypass.
      if (status === "approved" && !opts?.bypassSuggestionGate && openSugRef.current.total > 0) {
        setApproveConfirm(true);
        return;
      }
      const navigationOwner = captureNavigationOwnership();
      setSubmitting(true);
      try {
        const trimmed = (overrideFeedback ?? feedback).trim();
        const concept = status === "rejected" ? rejectConcept.trim() || undefined : undefined;
        await updateArtifactStatus(artifact.id, status, trimmed || undefined, concept);
        setShowReject(false);
        setApproveConfirm(false);
        setFeedback("");
        setRejectConcept("");
        // After the verdict (and, for send-back, its feedback comment) posts,
        // move to the next thing waiting on the human.
        advanceOwnedNavigation(navigationOwner, artifact.id);
      } catch {
        /* store toasted + rolled back */
      } finally {
        setSubmitting(false);
      }
    },
    [submitting, offline, feedback, rejectConcept, updateArtifactStatus, artifact.id],
  );

  const approveCountdown = useConfirmCountdown(() => { void runWhole("approved"); });
  const { countdown, countdownMax, armed, arm, cancel } = approveCountdown;
  // #465 — an armed auto-approve must not fire into a dead connection.
  useEffect(() => {
    if (offline && armed) cancel();
  }, [offline, armed, cancel]);

  // #175 — arm the confirm-countdown on the RISING edge into all-look-right
  // (the human just marked the last file). Mount-initialised so a reload of an
  // already-all-reviewed draft does NOT surprise-arm; a user Cancel latches
  // `held` so it can't immediately re-fire.
  const prevAllLookRightRef = useRef(allLookRight);
  useEffect(() => {
    const prev = prevAllLookRightRef.current;
    prevAllLookRightRef.current = allLookRight;
    if (!reviewActive) return;
    if (allLookRight && !prev && countdown === null && !approveCountdown.held) {
      // H1 (#202) — reaching all-look-right normally arms the approve countdown.
      // With a suggestion still open, surface the confirm instead so the human
      // can't sail past their own unresolved proposal on the auto-window.
      if (openSugRef.current.total > 0) setApproveConfirm(true);
      else arm(3);
    }
    // Leaving all-look-right (e.g. a file gets flagged) cancels a pending approve.
    if (!allLookRight && countdown !== null) cancel();
  }, [allLookRight, reviewActive, countdown, approveCountdown.held, arm, cancel]);

  // --- Disposition + action handlers ---------------------------------------
  // H1 (#202) — marking a file "Looks right" while a suggestion on THAT file is
  // still open is a mini-approval: the first press arms the per-file confirm,
  // the confirm (or a second press) marks it. Pure so the keyboard handler can
  // decide whether to advance BEFORE the async mark runs.
  const lookRightGated = useCallback(
    (path: string) => {
      const fo = openSugRef.current.byFile[path];
      return !!fo && fo.total > 0 && lookRightConfirmPath !== path;
    },
    [lookRightConfirmPath],
  );
  const markLookRight = useCallback(
    async (path: string, opts?: { bypassSuggestionGate?: boolean }) => {
      if (!opts?.bypassSuggestionGate && lookRightGated(path)) {
        setLookRightConfirmPath(path);
        return;
      }
      setLookRightConfirmPath(null);
      try { await setChangesetFileReview(artifact.id, path, "reviewed"); } catch { /* toasted */ }
    },
    [setChangesetFileReview, artifact.id, lookRightGated],
  );

  const markNeedsChanges = useCallback(
    async (path: string) => {
      setReasonDrafts((d) => (path in d ? d : { ...d, [path]: reviewReasons[path] ?? "" }));
      try { await setChangesetFileReview(artifact.id, path, "needs_changes", reviewReasons[path]); } catch { /* toasted */ }
      // Focus the reason box after it mounts.
      setTimeout(() => reasonBoxRef.current?.focus(), 0);
    },
    [setChangesetFileReview, artifact.id, reviewReasons],
  );

  const persistReason = useCallback(
    async (path: string) => {
      const draft = reasonDrafts[path];
      if (draft === undefined) return;
      try { await setChangesetFileReview(artifact.id, path, "needs_changes", draft); } catch { /* toasted */ }
    },
    [reasonDrafts, setChangesetFileReview, artifact.id],
  );

  const approveAll = useCallback(async () => {
    // Mark every not-yet-look-right file reviewed; the rising-edge effect then
    // arms the approve countdown (so it's still a visible, cancellable window).
    const toMark = files.filter((f) => deriveChangesetDisposition(reviewState, f.path) !== "reviewed");
    for (const f of toMark) {
      try { await setChangesetFileReview(artifact.id, f.path, "reviewed"); } catch { /* toasted */ }
    }
  }, [files, reviewState, setChangesetFileReview, artifact.id]);

  const sendBack = useCallback(async () => {
    const paths = flaggedFiles.map((f) => f.path);
    if (paths.length === 0) return;
    // Persist any un-blurred reason drafts, then compose the feedback from the
    // freshest reasons (local drafts win over persisted).
    const reasons: Record<string, string> = {};
    for (const p of paths) {
      const draft = reasonDrafts[p];
      const reason = (draft ?? reviewReasons[p] ?? "").trim();
      if (reason) reasons[p] = reason;
      if (draft !== undefined) {
        try { await setChangesetFileReview(artifact.id, p, "needs_changes", draft); } catch { /* toasted */ }
      }
    }
    const composed = composeSendBackFeedback(paths, reasons);
    await runWhole("revised", composed);
  }, [flaggedFiles, reasonDrafts, reviewReasons, setChangesetFileReview, artifact.id, runWhole]);

  const beginApprove = useCallback(() => {
    // H1 (#202) — the whole-changeset approve entry point (the ⏎ keymap and the
    // Approve-changeset button). Gate straight to the confirm when a suggestion
    // is open; otherwise arm the normal visible countdown.
    if (openSugRef.current.total > 0) { setApproveConfirm(true); return; }
    arm(3);
  }, [arm]);

  const fireDerivedAction = useCallback(() => {
    if (anyFlagged) { void sendBack(); return; }
    if (allLookRight) { beginApprove(); return; }
    void approveAll();
  }, [anyFlagged, allLookRight, sendBack, beginApprove, approveAll]);

  // --- Keyboard: routed through the ONE central keymap, scoped to focus -----
  // A ref-held handler keeps every closure fresh without re-subscribing per
  // keystroke; the listener re-binds only when focus/interactivity changes.
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    // While ANY overlay is open (command palette, settings — INCLUDING this
    // PR's own `?` cheat-sheet, a focus-trapped dialog with no input), the
    // changeset behind it must not act on keystrokes: mirror App.tsx's
    // overlayOpenRef suppression (App.tsx:245). Return WITHOUT stopPropagation so
    // Esc / `?` / n / q still reach the global handler and can close the overlay.
    if (useOverlayStore.getState().count > 0) return;
    // Never steal keys while the human is typing (reason box, composer, reject).
    const t = e.target as HTMLElement | null;
    const tag = t?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable === true) return;
    const intent = resolveChangesetKey(e);
    if (!intent) return;
    // #642 item 1 — this capture-phase listener runs while the changeset is
    // SELECTED, whatever holds DOM focus. Enter on a focused button or link
    // (the banner chip or Next-up "Open" you just pressed, a sidebar row, a
    // button inside this card) is that control's own activation; taking it
    // here ran the derived action, which with nothing flagged marks EVERY
    // file reviewed server-side. Let the native activation through. a/r/j/k
    // are unchanged.
    if ((intent === "fireDerivedAction" || intent === "approveAll") &&
      t?.closest?.("button, a[href], [role='button'], summary")) return;
    // Handle it here AND stop the global App handler (a/r/j/k) from also firing.
    e.preventDefault();
    e.stopPropagation();
    const goto = (i: number) => {
      const next = Math.max(0, Math.min(i, files.length - 1));
      setActiveIdx(next);
      setActiveAnchor(null);
      if (reviewAll) {
        setTimeout(() => document.querySelector(`[data-changeset-file="${next}"]`)?.scrollIntoView?.({ block: "start", behavior: "smooth" }), 0);
      }
    };
    const act: Record<ChangesetIntent, () => void> = {
      lookRight: () => {
        const f = files[clampedIdx];
        if (!f) return;
        // H1 (#202) — when the per-file confirm arms, stay on the file so the
        // human sees (and can confirm) it; only advance on an actual mark.
        const gated = lookRightGated(f.path);
        void markLookRight(f.path);
        if (!gated) goto(clampedIdx + 1);
      },
      needsChanges: () => {
        const f = files[clampedIdx];
        if (f) void markNeedsChanges(f.path);
      },
      nextFile: () => goto(clampedIdx + 1),
      prevFile: () => goto(clampedIdx - 1),
      // #642 item 1 (Mitch, 11-13) — with NO file marked yet, a bare ⏎ does
      // nothing: approving every file unseen is ⇧⏎'s explicit job. Once any
      // file is marked (looks right or needs changes), ⏎ runs the derived
      // action as before.
      // #656 item 3 (Mitch, 11-14) — with SOME files marked and others still
      // unreviewed, ⏎ moves to the next unreviewed file (wrapping) instead of
      // marking the rest "looks right" unseen; ⇧⏎ stays the explicit
      // approve-all. Once every file is marked, ⏎ runs the derived action
      // (send back if any are flagged, else the approve countdown).
      fireDerivedAction: () => {
        if (lookRightCount === 0 && flaggedCount === 0) return;
        if (pendingCount > 0) {
          for (let k = 1; k <= files.length; k++) {
            const j = (clampedIdx + k) % files.length;
            if (dispositions[j] === "pending") { goto(j); return; }
          }
          return;
        }
        fireDerivedAction();
      },
      approveAll: () => { void approveAll(); },
    };
    act[intent]();
  };
  useEffect(() => {
    // Review keys (a/r/j/k/⏎) belong to the OPEN review only — never bound on a
    // closed changeset in the late follow-up lane.
    if (!isFocused || !reviewActive) return;
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    document.addEventListener("keydown", listener, true);
    return () => document.removeEventListener("keydown", listener, true);
  }, [isFocused, reviewActive]);

  // ------------------------------------------------------------------------
  const renderFileDiff = (file: ChangesetFile) => {
    // X3 — computed ONCE here so it propagates to review-all + file-by-file +
    // rail from one edit: a genuinely all-added file drops the per-line green
    // fill (kept the `+` gutter) and takes a single green left-edge rule instead.
    const allAdded = isAllAdded(file);
    const byLine = commentsByFileLine[file.path] ?? {};
    const xByLine = crossFileByFileLine[file.path] ?? {};
    // W1 (#312) — the diff body rounds its OWN bottom corners. The file card
    // that wraps it no longer carries `overflow-hidden` (that clip box made the
    // card a sticky containing-block and defeated the pinned header), so the
    // card can't clip these corners for us. The diff is always the last element
    // in the card, so its own bottom radius + overflow-hidden restores the
    // rounded card silhouette.
    return (
      <div className={`font-mono text-[13px] leading-[20px] bg-surface-primary rounded-b-[3px] overflow-hidden ${allAdded ? "border-l-2 border-accent-green/50" : ""}`}>
        {file.hunks.length === 0 && (
          <div className="px-3 py-2 text-2xs text-text-muted italic">No diff hunks for this file.</div>
        )}
        {file.hunks.map((hunk, hi) => {
          // P2 fix 1 (round-11 MED) — the HUNK grain, finally reachable. The
          // guidance has promised "scope to exactly that hunk … not a whole-file
          // tour" since O2, but every live call site emitted {kind:"file"} — the
          // hunk branch had zero production callers. The hunk header is the one
          // place a reader is already looking at a single hunk, so the affordance
          // lives there, carrying the hunk's REAL line range (derived from its
          // line numbers; withheld when the agent supplied none).
          const range = hunkLineRange(hunk);
          const hunkHeaderBar = (hunk.header || range) && (
            <div className="flex items-start gap-2 font-mono text-2xs text-accent-cyan bg-surface-code px-3 py-1 border-y border-border-subtle">
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{hunk.header}</span>
              {range && (
                <WalkMeThroughButton
                  compact
                  target={{
                    kind: "hunk",
                    filePath: file.path,
                    artifactId: artifact.id,
                    ownerSessionId: artifact.sessionId,
                    // P2 review F1 — a DELETED file's path is gone from the
                    // working tree entirely; the ask has to say so.
                    ...(file.changeType === "deleted" ? { fileRemoved: true } : {}),
                    ...range,
                  }}
                  className="-my-0.5"
                />
              )}
            </div>
          );
          return (
          <div key={hi}>
            {hunkHeaderBar}
            {hunk.lines.map((line, li) => {
              const newLine = line.newLine ?? null;
              const oldLine = line.oldLine ?? null;
              // #186 — a line's comment anchor is its NEW-side number (add / ctx),
              // or — when there is no new-side line (a `del`) — its OLD-side
              // number, tagged side:"old". This makes removed lines (and a fully
              // deleted file, which is ALL del lines) commentable, and keeps
              // add/ctx lines byte-identical to the pre-#186 new-side behavior.
              const anchorSide: "old" | "new" = newLine == null ? "old" : "new";
              const anchorLine = newLine == null ? oldLine : newLine;
              // #187 — gutters/composers/threads follow commentsUnlocked (draft OR
              // approved), NOT reviewActive: late follow-up commenting on a closed
              // changeset stays live while its review affordances are gone.
              const commentable = commentsUnlocked && anchorLine != null;
              const lineComments = anchorLine != null ? byLine[sideLineKey(anchorSide, anchorLine)] ?? [] : [];
              // Cross-file chips are new-side only, so an old-side lookup is
              // always empty — a removed line never shows a stray cross-file chip.
              const xfileChips = anchorLine != null ? xByLine[sideLineKey(anchorSide, anchorLine)] ?? [] : [];
              const isActive =
                commentable &&
                activeAnchor?.path === file.path &&
                activeAnchor.line === anchorLine &&
                activeAnchor.side === anchorSide;
              const anchorKey =
                anchorLine != null ? `line:${file.path}:${anchorSide === "old" ? "old:" : ""}${anchorLine}` : undefined;
              return (
                <div key={`${hi}-${li}`} data-comment-anchor={anchorKey}>
                  <div className={`flex group ${line.kind === "del" ? "bg-accent-red-dim/30" : line.kind === "add" && !allAdded ? "bg-accent-green-dim/30" : ""}`}>
                    {commentable ? (
                      <LineGutter
                        lineNum={anchorLine!}
                        commentCount={lineComments.length}
                        active={!!isActive}
                        activeMode={mode}
                        onOpen={(m) => { setActiveAnchor({ path: file.path, line: anchorLine!, side: anchorSide }); setMode(m); }}
                        onClose={() => setActiveAnchor(null)}
                        className="w-10 shrink-0 pr-0.5"
                      />
                    ) : (
                      <span className="w-10 shrink-0" />
                    )}
                    <span className="w-8 shrink-0 text-right pr-1 py-0.5 text-2xs text-text-muted select-none">{line.oldLine ?? ""}</span>
                    <span className="w-8 shrink-0 text-right pr-2 py-0.5 text-2xs text-text-muted select-none border-r border-border-subtle">{line.newLine ?? ""}</span>
                    <span className={`w-5 shrink-0 text-center py-0.5 select-none font-bold ${line.kind === "del" ? "text-accent-red" : line.kind === "add" ? "text-accent-green" : "text-text-muted"}`}>
                      {line.kind === "del" ? "−" : line.kind === "add" ? "+" : " "}
                    </span>
                    <span className={`px-2 py-0.5 whitespace-pre-wrap break-words flex-1 min-w-0 ${line.kind === "ctx" ? "text-text-secondary" : "text-text-primary"}`}>
                      {line.content || " "}
                    </span>
                    {xfileChips.length > 0 && (
                      <span className="shrink-0 self-center mr-2 inline-flex items-center gap-1 text-2xs font-bold text-accent-blue bg-accent-blue-dim rounded px-1.5 py-0.5 font-mono" title="Part of a cross-file comment thread">
                        ↔ cross-file
                      </span>
                    )}
                  </div>
                  {commentable && lineComments.length > 0 && (
                    <SuggestionLineFeedback
                      lineComments={lineComments}
                      lineNum={anchorLine!}
                      side={anchorSide}
                      artifactId={artifact.id}
                      filePath={file.path}
                      hideChips={!!isActive}
                      onOpenLine={() => { setActiveAnchor({ path: file.path, line: anchorLine!, side: anchorSide }); setMode("comment"); }}
                    />
                  )}
                  {isActive && (
                    <LineComposer
                      lineNum={anchorLine!}
                      artifactId={artifact.id}
                      filePath={file.path}
                      // A removed line has no new-side text to Suggest against — pass
                      // it only for new-side lines so Suggest stays available there.
                      lineText={anchorSide === "new" ? line.content : undefined}
                      side={anchorSide}
                      // #187 — in the late lane: withhold Suggest (a review action)
                      // and surface the follow-up honesty marker.
                      allowSuggest={reviewActive}
                      followUpLane={followUpLane}
                      mode={mode}
                      setMode={setMode}
                      existingComments={lineComments}
                      onClose={() => setActiveAnchor(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
          );
        })}
      </div>
    );
  };

  /** The two per-file disposition buttons + the inline needs-changes reason box. */
  const renderDispositionControls = (file: ChangesetFile) => {
    if (!reviewActive) return null;
    const disp = deriveChangesetDisposition(reviewState, file.path);
    return (
      <div className="ml-auto flex items-center gap-1.5" data-testid="disposition-controls">
        <button
          type="button"
          onClick={() => markLookRight(file.path)}
          aria-pressed={disp === "reviewed"}
          data-testid="looks-right"
          className={`px-2 py-1 text-2xs font-semibold rounded border transition-colors inline-flex items-center gap-1 ${
            disp === "reviewed"
              ? "text-accent-green border-accent-green bg-accent-green-dim"
              : "text-text-secondary border-border-default hover:bg-surface-hover"
          }`}
          title="This file looks right"
        >
          ✓ Looks right
        </button>
        <button
          type="button"
          onClick={() => markNeedsChanges(file.path)}
          aria-pressed={disp === "needs_changes"}
          data-testid="needs-changes"
          className={`px-2 py-1 text-2xs font-semibold rounded border transition-colors inline-flex items-center gap-1 ${
            disp === "needs_changes"
              ? "text-accent-amber border-accent-amber bg-accent-amber-dim"
              : "text-text-secondary border-border-default hover:bg-surface-hover"
          }`}
          title="Flag this file for changes (captures a reason)"
        >
          ↻ Needs changes
        </button>
      </div>
    );
  };

  const renderNeedsBox = (file: ChangesetFile, focusable: boolean) => {
    if (!reviewActive || deriveChangesetDisposition(reviewState, file.path) !== "needs_changes") return null;
    return (
      <div
        className="m-3 border border-accent-amber border-l-[3px] rounded-r-lg bg-surface-secondary overflow-hidden"
        data-testid="needs-box"
      >
        <div className="flex items-center gap-2 px-3 py-2 text-2xs font-semibold text-accent-amber">
          ↻ Tell the agent what to change in <span className="font-mono text-text-secondary font-medium">{file.path}</span>
        </div>
        <div className="px-3 pb-2.5">
          <textarea
            ref={focusable ? reasonBoxRef : undefined}
            rows={2}
            value={reasonDrafts[file.path] ?? reviewReasons[file.path] ?? ""}
            onChange={(e) => setReasonDrafts((d) => ({ ...d, [file.path]: e.target.value }))}
            onBlur={() => persistReason(file.path)}
            aria-label={`Reason this file needs changes: ${file.path}`}
            placeholder="e.g. keep the TTL bump on the login path — the OAuth callback never goes through this middleware"
            className="w-full px-2 py-1.5 bg-surface-secondary border border-border-default rounded text-xs text-text-primary placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-amber resize-none"
          />
        </div>
      </div>
    );
  };

  /** H1 (#202) — the per-file "Looks right" confirm, scoped to THAT file's open
   *  suggestions. Naming the open states so marking it settled is a considered
   *  call, not an accident. "Looks right anyway" bypasses the gate. */
  const renderLookRightConfirm = (file: ChangesetFile) => {
    if (!reviewActive || lookRightConfirmPath !== file.path) return null;
    const fo = openSug.byFile[file.path];
    if (!fo || fo.total === 0) return null;
    return (
      <div
        className="m-3 border border-accent-amber border-l-[3px] rounded-r-lg bg-accent-amber-dim/15 overflow-hidden"
        data-testid="looks-right-confirm"
      >
        <div className="px-3 py-2 text-2xs text-text-secondary">
          <span className="text-accent-amber font-semibold">
            ⚠ {fo.total} of your suggestions {fo.total === 1 ? "is" : "are"} still open ({describeOpenStates(fo)})
          </span>{" "}
          on <span className="font-mono text-text-secondary">{file.path}</span> — mark it look-right anyway?
        </div>
        <div className="flex items-center gap-2 px-3 pb-2.5">
          <button
            type="button"
            onClick={() => void markLookRight(file.path, { bypassSuggestionGate: true })}
            data-testid="looks-right-anyway"
            className="px-2.5 py-1 text-2xs font-semibold text-text-inverse bg-accent-amber rounded hover:bg-accent-amber/85 transition-colors"
            title="Mark this file look-right even though your suggestion is still open"
          >
            ✓ Looks right anyway
          </button>
          <button
            type="button"
            onClick={() => setLookRightConfirmPath(null)}
            className="text-2xs text-text-muted hover:text-text-secondary"
          >
            Keep reviewing
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3" data-changeset-focused={isFocused ? "true" : undefined}>
      {/* Q6 (#232) — external-review banner, ABOVE everything: the reader must
          know whose code this is before they read a line of it. Artifact-level
          only; the per-file headers below are untouched. */}
      {content.reviewIntent === "external" && <ExternalReviewBanner source={content.source} />}
      {/* S2 (round-14 "THE DEFAULTS") — the WHAT-in-prose. `content.summary` has
          existed on ChangesetContent since #171 but was rendered NOWHERE, so the
          "what changed, in one sentence" the agent wrote was stored and shown to
          no one. Render it as the purpose line at the very top — above the file
          list, right by the risk chips — so the reader knows what this change is
          FOR before scanning file counts and diffs. Optional field: renders only
          when present; absent leaves today's layout byte-identical. */}
      {content.summary && content.summary.trim() && (
        <p
          data-testid="changeset-summary"
          className="prose-field text-sm text-text-secondary leading-snug px-1 break-words"
        >
          {content.summary}
        </p>
      )}
      {/* X2 — the DERIVED large-PR split chip. A big change split across several
          present_changeset calls at feature boundaries (each tagged with the
          same `featureId`) is INVISIBLE on the card today — this makes the split
          honest: "Part of <feature> · N of M", computed from the session's live
          same-feature changesets (changesetSplitInfo). ADVISORY ONLY — it is a
          label, never a gate; each part still approves on its own. Self-hides
          when the feature tag is absent or this is the only live part. */}
      {splitInfo && (
        <div
          data-testid="changeset-split-chip"
          className="inline-flex items-center gap-1.5 text-2xs font-semibold text-accent-blue bg-accent-blue-dim rounded px-2 py-1"
          title={`This change was split across ${splitInfo.total} changesets sharing the "${splitInfo.feature}" feature, reviewed as separate parts. Advisory only — each part approves on its own.`}
        >
          <span aria-hidden>⧉</span>
          <span>
            Part of <b className="font-mono">{splitInfo.feature}</b>
            {splitInfo.index > 0 ? (
              <> · {splitInfo.index} of {splitInfo.total}</>
            ) : (
              <> · {splitInfo.total} parts</>
            )}
          </span>
        </div>
      )}
      {!replayActive && files.length > 0 && explanationHint && (
        <p className="text-xs text-text-secondary px-1">
          {explanationHint === "switch"
            ? "Switch to this changeset’s session in the Sessions bar to request an explanation."
            : "This tab can’t request explanations for this changeset’s session."}
        </p>
      )}
      {/* Summary strip */}
      <div
        className="flex items-center gap-4 flex-wrap px-3 py-2 bg-surface-secondary border border-border-subtle rounded text-xs text-text-secondary"
        style={{ fontVariantNumeric: "tabular-nums" }}
      >
        <span>
          <b className="text-text-primary">{files.length} file{files.length === 1 ? "" : "s"}</b>
        </span>
        <span>
          <span className="text-accent-green font-semibold">+{totals.additions}</span>{" "}
          <span className="text-accent-red font-semibold">−{totals.deletions}</span>
        </span>
        {content.risks && content.risks.length > 0 && (
          <span className="flex items-center gap-1.5">
            {content.risks.map((r) => (
              // T3 (round-14 LOW) — the amber-token overload: the SAME dim-amber
              // rendered "N waiting" (act), "N for you" (count), "Draft, awaiting
              // review" (status) AND "⚠ RISK" (warning) — four meanings, one color,
              // at 10px. A risk is a WARNING about the code, NOT a your-turn signal,
              // so it leaves the dim-amber "needs you" family and takes a SOLID
              // amber warning fill (text-text-inverse on bg-accent-amber — the same
              // AA-pinned pairing the solid-amber Send-back / Approve-anyway buttons
              // use: 8.41:1 dark / 6.31:1 light). Dim-amber now reads as one lane
              // ("needs you"); solid amber + ⚠ reads as "caution" — distinct at a
              // glance without repainting the palette.
              <span key={r} className="inline-flex items-center gap-1 text-2xs font-bold tracking-wide uppercase text-text-inverse bg-accent-amber rounded px-1.5 py-0.5">
                ⚠ {r}
              </span>
            ))}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3">
          {/* Review-all toggle */}
          <span className="inline-flex border border-border-default rounded overflow-hidden" role="group" aria-label="Review mode">
            <button
              type="button"
              onClick={() => setReviewAll(false)}
              aria-pressed={!reviewAll}
              className={`text-2xs font-semibold px-2.5 py-1 ${!reviewAll ? "bg-surface-active text-accent-blue" : "bg-surface-elevated text-text-muted hover:bg-surface-hover"}`}
            >
              File-by-file
            </button>
            <button
              type="button"
              onClick={() => setReviewAll(true)}
              aria-pressed={reviewAll}
              className={`text-2xs font-semibold px-2.5 py-1 ${reviewAll ? "bg-surface-active text-accent-blue" : "bg-surface-elevated text-text-muted hover:bg-surface-hover"}`}
            >
              Review all ↧
            </button>
          </span>
          <span className="text-2xs text-text-muted" style={{ fontVariantNumeric: "tabular-nums" }} data-testid="disposition-summary">
            <b className="text-accent-green">{lookRightCount} look right</b>
            {flaggedCount > 0 && <> · <b className="text-accent-amber">{flaggedCount} needs {flaggedCount === 1 ? "change" : "changes"}</b></>}
            {" · "}{files.length} files
          </span>
        </span>
      </div>

      {/* R4 P-B (#284) — a changeset-level visual: "the shape of what this PR
          touches" — a diagram or file map that frames the whole diff before the
          reader dives into hunks. Sits above the file rail; self-hides when the
          changeset carries none. Composers follow the comment-lock (draft or
          approved live; terminal / replay read-only). Before R4 these were
          silently stripped at schema parse. */}
      <ArtifactVisuals artifactId={artifact.id} visuals={content.visuals ?? []} readOnly={!commentsUnlocked} cap />

      {reviewAll ? (
        /* --- Review-all: every file's diff stacked in one scroll ------------ */
        <div className="space-y-3">
          {/* W1 (#312) — the file card no longer carries `overflow-hidden`: it
              would clip the sticky header to the card box (making the card the
              header's scroll container), so the header scrolled away with the
              card instead of pinning. The header rounds its own top corners and
              the diff body its bottom corners, restoring the rounded card. */}
          {files.map((f, i) => (
            <div key={`${f.path}-${i}`} data-changeset-file={i} className="border border-border-subtle rounded bg-surface-primary">
              {/* P2 (round-11 UX) — the file-path row does NOT wrap at review
                  widths: the DIRECTORY truncates (the basename always survives —
                  review F3) so the actions stay on ONE 41px line instead of
                  pushing the header to a second row on a deep path. Below
                  1100px — where the row genuinely cannot hold path + stats +
                  three actions — it wraps again rather than overlapping. */}
              {/* W1 (#312) — STICKY so the per-file verdict buttons ("✓ Looks
                  right / ↻ Needs changes") stay in reach while a long file's
                  diff scrolls: the header pins to the top of the artifact
                  scroll pane (ArtifactPanel's overflow-y-auto), then releases
                  when the next file's card reaches the top — standard sticky
                  section-header behavior. `bg-surface-primary` is opaque so diff
                  lines don't bleed through when pinned; z-20 rides above diff
                  content + WHERE-overlay badges but below modals/toasts (z-40+).
                  rounded-t-[3px] rounds the top corners the card no longer
                  clips. */}
              <div className="sticky top-0 z-20 rounded-t-[3px] flex flex-wrap min-[1100px]:flex-nowrap items-center gap-2 px-3 py-2 border-b border-border-subtle font-mono text-xs bg-surface-primary">
                <span className={`font-bold text-2xs shrink-0 ${changeMark[f.changeType].cls}`}>{changeMark[f.changeType].letter}</span>
                <FilePathLabel path={f.path} />
                <OpenInEditorLink filePath={f.path} line={1} />
                <span className="ml-auto flex items-center gap-2 shrink-0">
                  {/* X3 — the "New file" pill rides the RIGHT action group in
                      BOTH headers (here + the sticky active-file header), so an
                      all-added file's "this is new" signal sits consistently
                      with the other header actions. `flex-wrap` on the header
                      lets this whole group drop below the path under 1100px. */}
                  {isAllAdded(f) && <NewFilePill additions={fileStats(f).additions} />}
                  {/* U1 — the WHERE-overlay also rides the stacked review-all
                      header (this is a <div>, so the badge sits inline). */}
                  {findingOverlayByFile[f.path] && (
                    <FileFindingBadge overlay={findingOverlayByFile[f.path]!} onJump={jumpToFinding} />
                  )}
                  <WalkMeThroughButton target={{ kind: "file", filePath: f.path, artifactId: artifact.id, ownerSessionId: artifact.sessionId }} />
                  {renderDispositionControls(f)}
                </span>
              </div>
              {renderNeedsBox(f, false)}
              {renderLookRightConfirm(f)}
              {renderFileDiff(f)}
            </div>
          ))}
        </div>
      ) : (
        /* --- File-by-file: rail + single diff pane ------------------------- */
        <div className="grid grid-cols-1 min-[820px]:grid-cols-[240px_1fr] gap-3">
          {/* File rail */}
          <div className="border border-border-subtle rounded bg-surface-secondary py-2 self-start">
            {/* Q4 (round-12 UX #4) — a real heading, same level as FINDINGS /
                THE WALK-THROUGH / NEEDS YOUR EYES, so a screen reader can jump
                to the file picker instead of arrowing to it. Classes verbatim. */}
            <h3 className="px-3 pb-1.5 text-2xs font-semibold uppercase tracking-wide text-text-muted">Changed files</h3>
            <ul>
              {files.map((f, i) => {
                const mark = changeMark[f.changeType];
                const s = fileStats(f);
                const disp: ChangesetDisposition = dispositions[i] ?? "pending";
                const openComments = commentCountByFile[f.path] ?? 0;
                // M1 (#202) — an open (pending/countered) suggestion on this file
                // is a live negotiation, not an old comment: give it a DISTINCT
                // amber badge so it can't hide behind an undifferentiated count.
                const fileOpenSug = openSug.byFile[f.path];
                // U1 — the WHERE-overlay for this file (findings anchored to it).
                const findingOverlay = findingOverlayByFile[f.path];
                const isActive = i === clampedIdx;
                return (
                  // U1 — the row background/border move to the <li> so the whole
                  // row (including the findings badge, a SIBLING of the file-
                  // select button — never nested inside it) shares one highlight.
                  <li
                    key={`${f.path}-${i}`}
                    className={`flex items-stretch border-l-2 ${
                      isActive ? "bg-surface-active border-accent-blue" : "border-transparent hover:bg-surface-hover"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => { setActiveIdx(i); setActiveAnchor(null); }}
                      aria-current={isActive ? "true" : undefined}
                      className={`min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 font-mono text-[11.5px] text-left ${
                        isActive ? "text-text-primary" : "text-text-secondary"
                      }`}
                      title={`${mark.label} ${f.path}`}
                    >
                      <span className={`w-3 text-center font-bold text-2xs shrink-0 ${mark.cls}`} aria-label={mark.label}>{mark.letter}</span>
                      {/* Q4 (round-12 UX #2) — the picker used a plain
                          `truncate`, which ellipsizes TAIL-first inside a fixed
                          240px rail: every row in this repo's own changesets
                          read "packages/mc…" and the rail lost the one thing it
                          exists to tell you apart by. Reuse FilePathLabel — the
                          same dimmed-directory-truncates / basename-never-
                          shrinks split the file HEADERS have used since P2 —
                          rather than re-deriving it. Own testid stem so the
                          header's pins stay single-element. */}
                      <span className="flex-1 min-w-0">
                        <FilePathLabel
                          path={f.path}
                          testId="changeset-rail-file"
                          tight
                          baseClassName={`font-semibold ${isActive ? "text-text-primary" : "text-text-secondary"}`}
                          // The SELECTED row is bg-surface-active, the one dark
                          // surface where text-muted is 4.16:1 — step the dim up
                          // to secondary there (7.29:1) rather than ship the
                          // first sub-AA pairing this batch is here to remove.
                          dirClassName={isActive ? "text-text-secondary" : "text-text-muted"}
                        />
                      </span>
                      <StatBar additions={s.additions} deletions={s.deletions} />
                      {fileOpenSug && fileOpenSug.total > 0 && (
                        <span
                          data-testid="open-suggestion-badge"
                          className="shrink-0 text-2xs text-accent-amber bg-accent-amber-dim font-sans font-bold rounded-full px-1.5 py-0.5"
                          title={`${fileOpenSug.total} open suggestion${fileOpenSug.total === 1 ? "" : "s"} (${describeOpenStates(fileOpenSug)})`}
                        >
                          !{fileOpenSug.total}
                        </span>
                      )}
                      {disp === "pending" && openComments > 0 ? (
                        /* Q4 (round-12 UX #5, a11y half) — the ● was a literal
                           bullet character sitting in innerText, so the unread
                           dot announced as "black circle 3". Hide the glyph and
                           give the count a noun. sr-only rather than aria-label
                           because a bare <span> has the generic role, where
                           aria-label is prohibited and gets dropped. */
                        <span
                          className="shrink-0 text-2xs text-accent-blue font-sans font-bold"
                          title={`${openComments} comment${openComments === 1 ? "" : "s"}`}
                        >
                          <span aria-hidden="true">●</span>
                          {openComments}
                          <span className="sr-only"> open comment{openComments === 1 ? "" : "s"}</span>
                        </span>
                      ) : (
                        <DispChip disposition={disp} />
                      )}
                    </button>
                    {/* U1 — the WHERE-overlay badge: a SIBLING button (never
                        nested in the file-select button) so a click jumps to the
                        pinned finding without a nested-interactive a11y break. */}
                    {findingOverlay && <FileFindingBadge overlay={findingOverlay} onJump={jumpToFinding} />}
                  </li>
                );
              })}
            </ul>

            {/* Cross-file comment cards */}
            {crossFileComments.map((c) => (
              <div key={c.id} className="mx-2 mt-2.5 p-2 bg-accent-blue-dim border border-border-focus rounded text-2xs text-text-secondary leading-snug">
                <div className="text-2xs font-bold tracking-wide text-accent-blue mb-0.5">CROSS-FILE COMMENT</div>
                <div>{c.content}</div>
                <div className="font-mono text-[10.5px] text-text-primary mt-1">
                  {(c.target.anchors ?? []).map((a, i) => (
                    <span key={`${a.filePath}-${a.lineStart}`}>{i > 0 ? " ↔ " : ""}{a.filePath}:{a.lineStart}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Diff pane for the active file */}
          {/* W1 (#312) — no `overflow-hidden` here either, so the active
              file's header can pin (see the review-all card above). */}
          <div className="min-w-0 border border-border-subtle rounded bg-surface-primary" data-changeset-file={clampedIdx}>
            {activeFile ? (
              <>
                {/* P2 (round-11 UX) — see the review-all header above: one line
                    at review widths (directory truncates, basename survives),
                    wrapping only below 1100px. */}
                {/* W1 (#312) — sticky here too, so mouse users (who lack the
                    `a` / `r` keyboard shortcuts) keep the verdict buttons in
                    reach on a long file. Only this one-line header pins; the
                    keyboard hint strip below stays static and scrolls away. */}
                <div className="sticky top-0 z-20 rounded-t-[3px] flex flex-wrap min-[1100px]:flex-nowrap items-center gap-2 px-3 py-2 border-b border-border-subtle font-mono text-xs bg-surface-primary">
                  <span className={`font-bold text-2xs shrink-0 ${changeMark[activeFile.changeType].cls}`}>{changeMark[activeFile.changeType].letter}</span>
                  <FilePathLabel path={activeFile.path} />
                  <OpenInEditorLink filePath={activeFile.path} line={1} />
                  <span className="ml-auto flex items-center gap-2 shrink-0">
                    {(() => {
                      const s = fileStats(activeFile);
                      return (
                        <span className="text-2xs text-text-muted" style={{ fontVariantNumeric: "tabular-nums" }}>
                          <span className="text-accent-green">+{s.additions}</span>{" "}
                          <span className="text-accent-red">−{s.deletions}</span>
                        </span>
                      );
                    })()}
                    {/* X3 — the "New file" pill next to the per-file stats. */}
                    {isAllAdded(activeFile) && <NewFilePill additions={fileStats(activeFile).additions} />}
                    <WalkMeThroughButton target={{ kind: "file", filePath: activeFile.path, artifactId: artifact.id, ownerSessionId: artifact.sessionId }} />
                    {renderDispositionControls(activeFile)}
                  </span>
                </div>
                {/* Keyboard hint strip */}
                {reviewActive && (
                  <div className="flex items-center gap-x-4 gap-y-1 flex-wrap px-3 py-1.5 bg-surface-code border-b border-border-subtle text-[10.5px] text-text-muted">
                    <span><b className="text-text-secondary">a</b> looks right → next</span>
                    <span><b className="text-text-secondary">r</b> needs changes</span>
                    <span><b className="text-text-secondary">j</b>/<b className="text-text-secondary">k</b> next/prev file</span>
                    {lookRightCount === 0 && flaggedCount === 0
                      ? <span><b className="text-text-secondary">⇧⏎</b> approve all</span>
                      : pendingCount > 0
                        ? <span><b className="text-text-secondary">⏎</b> next unreviewed · <b className="text-text-secondary">⇧⏎</b> approve all</span>
                        : <span><b className="text-text-secondary">⏎</b> {derived === "sendBack" ? "send back" : "approve"}</span>}
                    <span className="ml-auto">press <b className="text-text-secondary">?</b> for all shortcuts</span>
                  </div>
                )}
                {renderNeedsBox(activeFile, true)}
                {renderLookRightConfirm(activeFile)}
                {renderFileDiff(activeFile)}
              </>
            ) : (
              <div className="px-3 py-4 text-xs text-text-muted">This changeset has no files.</div>
            )}
          </div>
        </div>
      )}

      {/* Whole-changeset action bar (draft + non-replay only) — DERIVED action.
          Stays gated on reviewActive: the late follow-up lane shows NO review
          actions (no Approve/Send-back/Reject, no countdown). */}
      {reviewActive && (
        <div className="space-y-2 pt-2 border-t border-border-default">
          {/* H1/M1 (#202) — the open-suggestion approve gate. Names the count +
              states AND lists the files carrying them, so file-by-file mode
              can't hide an unresolved negotiation. "Approve anyway" is the
              human's explicit call (bypasses the gate). */}
          {approveConfirm && openSug.total > 0 && (
            <div
              data-testid="approve-open-suggestions-confirm"
              className="space-y-1.5 p-2.5 rounded border border-accent-amber/40 bg-accent-amber-dim/15"
            >
              <div className="text-2xs text-text-secondary">
                <span className="text-accent-amber font-semibold">⚠ {openSuggestionsConfirmLabel(openSug)}</span>{" "}
                on <span className="font-mono text-text-secondary" data-testid="approve-confirm-files">{openSug.files.join(", ")}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void runWhole("approved", undefined, { bypassSuggestionGate: true })}
                  disabled={submitting || !!offline}
                  data-testid="approve-anyway"
                  className="px-2.5 py-1 text-2xs font-semibold text-text-inverse bg-accent-amber rounded hover:bg-accent-amber/85 disabled:opacity-50 transition-colors"
                  title={offline ?? "Approve the changeset even though your suggestions are still open"}
                >
                  Approve anyway
                </button>
                <button
                  type="button"
                  onClick={() => setApproveConfirm(false)}
                  disabled={submitting}
                  className="text-2xs text-text-muted hover:text-text-secondary"
                >
                  Keep reviewing
                </button>
              </div>
            </div>
          )}

          {/* Confirm-countdown (armed when all files look right) — #430 PR 5:
              the shared ApproveCountdown, same wording as the footer's. */}
          {armed && countdown !== null && countdown > 0 && (
            <ApproveCountdown countdown={countdown} countdownMax={countdownMax} onHold={cancel} hint="press to comment" />
          )}

          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-2xs text-text-secondary mr-auto max-w-[52ch]" data-testid="action-status">
              {anyFlagged ? (
                <>
                  <b className="text-accent-green">{lookRightCount} look right</b>, <b className="text-accent-amber">{flaggedCount} needs {flaggedCount === 1 ? "change" : "changes"}</b> — the flagged {flaggedCount === 1 ? "file goes" : "files go"} back for revision, the rest are accepted.
                </>
              ) : allLookRight ? (
                <><b className="text-accent-green">All {files.length} files look right.</b> Approving with a short window to add a comment.</>
              ) : (
                /* T3 (round-14 LOW) — the changeset is a TWO-LEVEL model
                   (per-file disposition → whole-changeset verdict), distinct by
                   design from the single Respond/Approve/Reject bar every other
                   artifact uses. A first-timer's confusion is "is per-file enough,
                   or is there a final step?" — so the idle cue names how the
                   levels relate: mark each file, and the changeset verdict follows.
                   It references ONLY controls visible in THIS state (the per-file
                   Looks-right/Needs-changes buttons + Approve all) — the whole-
                   "Approve changeset" button doesn't materialize until every file
                   is look-right, so naming it here would point at a hidden control. */
                <>Mark each file above Looks right / Needs changes and the changeset verdict follows — or trust it at a glance with <b className="text-text-primary">Approve all</b>.</>
              )}
            </span>

            <button
              type="button"
              onClick={() => { setShowReject((v) => !v); setRejectConcept((artifact.content as { concept?: { name?: string } } | null)?.concept?.name ?? ""); }}
              disabled={submitting}
              className="px-2.5 py-1 text-2xs font-semibold text-accent-red rounded border border-accent-red/30 hover:bg-accent-red-dim disabled:opacity-50 transition-colors"
              data-testid="reject-approach"
              title="Reject this approach — you don't want any version of this changeset. Remembered across sessions."
            >
              ✕ Reject
            </button>

            {derived === "sendBack" ? (
              <button
                type="button"
                onClick={() => void sendBack()}
                disabled={submitting || !!offline}
                className="px-3 py-1.5 text-xs font-semibold text-text-inverse bg-accent-amber rounded hover:bg-accent-amber/85 disabled:opacity-50 transition-colors inline-flex items-center gap-1.5"
                data-testid="send-back"
                title={offline ?? (`Send back ${flaggedCount} flagged ${flaggedCount === 1 ? "file" : "files"} for revision`)}
              >
                ↻ Send back {flaggedCount} {flaggedCount === 1 ? "file" : "files"}
              </button>
            ) : derived === "approve" ? (
              <button
                type="button"
                onClick={() => (armed ? cancel() : beginApprove())}
                disabled={submitting || !!offline}
                className="px-3 py-1.5 text-xs font-semibold text-text-inverse bg-accent-green rounded hover:bg-accent-green/85 disabled:opacity-50 transition-colors"
                data-testid="approve-changeset"
                title={offline ?? "Approve the whole changeset"}
              >
                ✓ Approve changeset
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void approveAll()}
                disabled={submitting || !!offline}
                className="px-3 py-1.5 text-xs font-semibold text-text-inverse bg-accent-green rounded hover:bg-accent-green/85 disabled:opacity-50 transition-colors"
                data-testid="approve-all"
                title={offline ?? (`Mark all ${files.length} files look-right and approve`)}
              >
                ✓ Approve all {files.length} files
              </button>
            )}
          </div>

          {showReject && (
            <div className="space-y-1.5 p-2.5 rounded border border-accent-red/30 bg-accent-red-dim/15">
              <label htmlFor="cs-reject-concept" className="block text-2xs font-medium text-text-secondary">
                What approach are you rejecting?{" "}
                <span className="font-normal text-text-muted">This is the key later proposals are matched against, by words and a short synonym list, not meaning. Name it in the words the agent would reuse.</span>
              </label>
              <input
                id="cs-reject-concept"
                autoFocus
                value={rejectConcept}
                onChange={(e) => setRejectConcept(e.target.value)}
                placeholder="e.g. “TTL refresh in the routes”"
                className="w-full px-2 py-1 bg-surface-secondary border border-border-default rounded text-xs text-text-primary placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-red"
              />
              <textarea
                rows={2}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                className="w-full px-2 py-1.5 bg-surface-secondary border border-border-default rounded text-xs text-text-primary placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-red resize-none"
                placeholder="Why are you rejecting this approach? (remembered across sessions)"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void runWhole("rejected")}
                  disabled={(submitting || !feedback.trim()) || !!offline}
                  className="px-2.5 py-1 text-2xs font-medium text-white bg-accent-red rounded hover:bg-accent-red/80 disabled:opacity-50 transition-colors"
                  title={offline ?? "Reject and remember this approach in this project (shared with your other projects as an advisory nudge only if cross-project publishing is on)"}
                >
                  Reject &amp; remember
                </button>
                <button type="button" onClick={() => setShowReject(false)} className="text-2xs text-text-muted hover:text-text-secondary">
                  Cancel
                </button>
              </div>
            </div>
          )}
          {/* #430 PR 3 review — "Dismiss — overcome by new information" for a
              changeset. Every other artifact gets it in ArtifactStatusActions'
              footer, which the changeset (its own two-level review) never
              renders — so the PendingBanner chip's ✕ was the ONLY way to close
              a stale changeset. Two-step, like that chip: obsolete can't be
              undone. */}
          <div className="flex items-center gap-2">
            {confirmDismiss ? (
              <>
                <button
                  title={offline ?? undefined}
                  type="button"
                  onClick={() => {
                    const navigationOwner = captureNavigationOwnership();
                    setConfirmDismiss(false);
                    setSubmitting(true);
                    void updateArtifactStatus(artifact.id, "obsolete", feedback.trim() || undefined)
                      .then(() => advanceOwnedNavigation(navigationOwner, artifact.id))
                      .catch(() => {})
                      .finally(() => setSubmitting(false));
                  }}
                  disabled={submitting || !!offline}
                  className="text-2xs text-text-secondary underline disabled:opacity-50"
                >
                  Dismiss? (can&apos;t be undone)
                </button>
                <button type="button" onClick={() => setConfirmDismiss(false)} className="text-2xs text-text-muted hover:text-text-secondary">
                  Keep it
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDismiss(true)}
                disabled={submitting}
                className="text-2xs text-text-muted hover:text-text-secondary disabled:opacity-50 transition-colors"
                title="This was valid but the discussion moved past it — close it without approving or rejecting"
              >
                Dismiss — overcome by new information
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
