# Suggested rules from project guidance

Design proposal for [#620, Phase 2](https://github.com/mitchjablonski/deepPairing/issues/620). Implementation requires Mitch's approval.

## Walk through one suggestion at a time

Phase 1's `deeppairing stance seed --dry-run` and `--dry-run --json` remain read-only. Add an explicit `deeppairing stance seed --review [<path>...]` in the standalone terminal. The person sees the canonical checkout, then one source location and escaped excerpt, the proposed phrase and reason, and the effect of confirming it. Treat this as a proposed rule from a document, including when the document is an accepted ADR.

- **Keep** requires typing `keep` at that candidate's prompt. Validate the exact phrase, reason and source on display and again before saving. Save just that candidate and show its ID and effect.
- **Edit** opens plain-text prompts for the phrase and reason. Redisplay the edited rule with the original source and require a fresh `keep`. **Skip** passes over the candidate for this walk. **Stop**, EOF or interrupt leaves the current and remaining candidates unsaved. Earlier receipts still apply.
- Require the person to launch the installed CLI in their own terminal. Use the `stance retire` pattern of interactive stdin and stdout, rejecting CI and Claude Code, plus the agent shell's permission hook for keep and remove. Expose neither a write API to the agent nor a scripting flag, acceptance token, or bulk approval. TTY and environment checks are guardrails and do not authenticate an OS principal. Any host that lets its agent operate the user's terminal or write their private state must enforce that boundary separately before enabling review.

The blind review kept 14 of 23 candidates (~61%, as reported in the handoff). Show at most **three** at a time and require the person to choose another page. Prefer explicit, independently understandable prohibitions and accepted ADR alternatives with a concrete drawback. Leave generic, qualified or ambiguous guidance in preview only. Show the remaining count, and let a person narrow by source path. Keep source order within each priority. This limits review cost without mistaking a short queue for better extraction.

## Scope and effect

A kept rule applies to **this user in this checkout**. Store it in a separate per-checkout record under the user's private deepPairing state outside the clone, keyed by canonical project root. The terminal list and matching tools can show the rule and reason to the person and their active local session. Keep it out of team rules, cross-project philosophy/publish, remote review and rejection history. A cloned or tracked file cannot grant approval by supplying a row. A second user or worktree makes its own decisions.

Use the same concept normalization and matching code as stances, with a distinct ask-only input. A matching `present_*` proposal gets one caution, and a matching direct edit gets the existing permission prompt with normal host permission settings. Use a narrow whole-phrase match, preserve the negation guard and never deny because of a suggested rule. A document can be stale, context-specific or authored by someone else, so a keep authorizes a check with the person. Explicit rejection still uses its existing stance behavior and takes precedence. Show “Confirmed from guidance” with the reason and relative file/line. Record the exact kept wording, source kind, relative path, line and a fingerprint of the bounded source snapshot. Store no raw source excerpt or artifact rejection ID.

## Changes, conflicts and recovery

- Reuse dry-run's existing-stance and candidate dedupe. Before presenting and again at save, check the normalized phrase against existing concepts, aliases and saved suggestions. Report covered duplicates without filling reasons, changing aliases or widening page-only rules. Check eligible, safely parsed sources for disagreements before duplicate collapse. If sources for the same rule materially disagree, show their locations and leave it unsaved. Preserve existing explicit stances and team behavior. Ambiguity left by lexical checks is for the person to resolve with edit or skip.
- Bind confirmation to the displayed source revision and exact final text. If guidance changes before save, discard the pending keep and rescan. Before acting on a matched saved rule, verify its bounded source fingerprint. Changed, removed, unreadable or unsafe source makes the rule inactive. List it as stale and offer a fresh review. A changed snapshot can only be accepted through a fresh review.
- Give each keep a stable receipt ID. Provide `stance seed --list` and interactive `stance seed --remove <id>` with scope, reason and a typed confirmation bound to the row version. Removal stops future asks and the source may appear in preview again. Skip and stop need no new persistent state.

## Trust and limits

Reuse the Phase 1 deterministic extractor, accepted ADR checks, `readSeedFile`, `hasUnsafeSeedText`, stance input/recovery checks and `safeText`. Read the supported guidance and ADR locations by default. Require explicitly selected paths to be Markdown inside the same canonical checkout. Refuse traversal beyond the root, symlink or junction components, non-regular files and raced reads at review and revalidation. Keep the 256 KiB file and 25 candidate ceilings. Also bound directory entries examined, total bytes, and the number of saved rules a hook can check within its time budget. Report when a scan hits a limit. Accept only private, non-linked managed state paths for writes. Use the existing lock and atomic-write primitives, with the duplicate check and save in one transaction.

Repository text is untrusted plain text. Run no commands, open no links from suggestions and send nothing to a model or network service during discovery or confirmation. Filter full source context before clipping, and screen every field including human edits and source paths before rendering or writing. Omit unsafe content without quoting it in errors, receipts or logs. Existing scans are heuristic and can miss plain-prose passwords. Keep the preview local and make the source path and final saved wording visible before confirmation. Validate trusted state and current source only for a match at runtime, within the existing gate budget.

## First slice and release decision

Ship only the terminal walk, private project-scoped storage, ask/caution behavior, list, and removal if the pilot passes. The companion's existing stance UI provides the model for confirmation. Add a companion entry later only if terminal access prevents people from using the walk, and require the same per-item human authorization.

Extend the stance seed and gate tests for dry-run parity and zero writes on start, skip, stop and failure. Cover edited confirmation, stale sources and rows, concurrent duplicate keeps, page-only scope, removal, secret filtering before display, path escapes and junctions, bounded reads, and cloned files trying to supply approved state. Exercise a real proposal and edit through their normal entry points. Verify no block, rejection record, or publish from a kept suggestion, with existing rejection and alias behavior preserved.

Run a fresh blind pilot against representative guidance. Proposed ship bars are at least 80% keep-as-shown among surfaced first-page candidates and at least one useful keep on the first page in a majority of checkouts with actionable guidance. Record elapsed review time, edits and false prompts. Any authority, secret or scope failure blocks release. If the short walk still underperforms, leave Phase 1 as preview and keep manual `stance add` as the path for durable rejections.
