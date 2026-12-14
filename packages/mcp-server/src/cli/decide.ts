/**
 * #620 — `deeppairing decide [decisionId]` for human interactive terminal use.
 *
 * Reads live sessions and open option cards from the running daemon via the
 * same bearer + project-hash-gated HTTP API the companion UI uses, and commits
 * either an option pick (`POST /api/decisions/:decisionId/pick`) or a fenced
 * whole-card rejection (`POST /api/decisions/:decisionId/reject`). Never writes
 * store files directly and never spawns a daemon.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  ArtifactSchema,
  DecisionContentSchema,
  decisionCanAcceptAnswer,
  isClosedArtifactStatus,
  nonAnswerableVerb,
  type Artifact,
  type DecisionContent,
  type DecisionOption,
} from "@deeppairing/shared";
import { readDaemonInfo } from "../daemon/lifecycle.js";
import { projectHashOf } from "../project-root.js";
import type { DecisionRecord } from "../store/store-interface.js";
import { safeText } from "./stance-allow.js";
import { extractAlsoFlags } from "./stance-add.js";
import { validateStanceAliasEdit } from "../store/stance-add.js";

const MIN_FEEDBACK = 3;
const MAX_FEEDBACK = 280;
const MAX_REASONING = 280;
const MAX_CONCEPT = 160;

export interface DecideIo {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  write: (text: string) => void;
  writeErr: (text: string) => void;
  readLine: (prompt: string) => Promise<string | null>;
  fetch: typeof fetch;
}

interface ActiveSessionEntry {
  sessionId: string;
  title?: string;
  label?: string;
}

interface DaemonStatePayload {
  sessionId?: string | null;
  artifacts?: unknown[];
  decisions?: unknown[];
  comments?: unknown[];
}

interface StateCommentSummary {
  id?: unknown;
  target?: { artifactId?: unknown };
  verdictFeedback?: unknown;
  content?: unknown;
}

interface FailedSessionRead {
  sessionId: string;
  label?: string;
  title?: string;
  reason: string;
}

interface OpenDecisionCard {
  sessionId: string;
  sessionLabel?: string;
  sessionTitle?: string;
  artifact: Artifact;
  decisionId: string;
  title: string;
  context: string;
  stakes?: "low" | "medium" | "high";
  options: DecisionOption[];
}

interface ClosedDecisionMatch {
  sessionId: string;
  decisionId: string;
  title: string;
  status: string;
  selectedOptionTitle?: string;
}

interface PendingStanceRecovery {
  sessionId: string;
  sessionLabel?: string;
  sessionTitle?: string;
  artifact: Artifact;
  decisionId: string;
  title: string;
  requestId: string;
  feedbackCommentId: string;
  feedback: string;
  concept?: string;
}

type CandidateChoice =
  | { kind: "open"; card: OpenDecisionCard }
  | { kind: "recovery"; recovery: PendingStanceRecovery };

interface CandidateLookup {
  open: OpenDecisionCard[];
  pendingStanceRecoveries: PendingStanceRecovery[];
  failedSessions: FailedSessionRead[];
  closedMatch?: ClosedDecisionMatch;
  invalidMatch?: { sessionId: string; id: string; reason: string };
}

interface DaemonTarget {
  base: string;
  headers: Record<string, string>;
}

function color(env: NodeJS.ProcessEnv) {
  const on = !env.NO_COLOR;
  const wrap = (code: string) => (s: string) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { red: wrap("31"), green: wrap("32"), bold: wrap("1"), dim: wrap("2"), cyan: wrap("36"), yellow: wrap("33") };
}

/** Interactive terminal checks matching `stance allow` / `stance retire`. */
export function decideSafetyRefusal(args: readonly string[], io: Pick<DecideIo, "env" | "stdinIsTTY" | "stdoutIsTTY">): string | null {
  if (args.some((a) => a.startsWith("-"))) {
    return "`decide` takes no flags. Run it yourself, interactively.";
  }
  if (io.env.CLAUDECODE === "1") {
    return "`decide` refuses to run inside Claude Code. Run it yourself in your own terminal, or decide in the companion.";
  }
  if (io.env.CI) return "`decide` refuses to run in CI.";
  if (!io.stdinIsTTY || !io.stdoutIsTTY) {
    return "`decide` needs an interactive terminal (stdin and stdout must be a TTY).";
  }
  return null;
}

function singleLineText(value: string): string {
  return safeText(value).replace(/\n/g, "⟨LF⟩").replace(/\t/g, "⟨TAB⟩");
}

function daemonTarget(io: Pick<DecideIo, "projectRoot">): DaemonTarget | null {
  const info = readDaemonInfo(io.projectRoot);
  if (!info?.port || !info.authToken) return null;
  return {
    base: `http://localhost:${info.port}`,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.authToken}`,
      "X-Project-Hash": projectHashOf(io.projectRoot),
    },
  };
}

function parseDecisionRecord(raw: unknown): DecisionRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.decisionId !== "string" || typeof rec.artifactId !== "string" || !Array.isArray(rec.options)) return null;
  return rec as unknown as DecisionRecord;
}

function normalizeArtifact(raw: unknown): Artifact | null {
  const parsed = ArtifactSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function extractVerifiedCardContent(
  artifact: Artifact,
  record: DecisionRecord | undefined,
): {
  decisionId: string;
  title: string;
  context: string;
  stakes?: "low" | "medium" | "high";
  options: DecisionOption[];
} | null {
  if (!record || artifact.type !== "decision" || record.artifactId !== artifact.id) return null;
  const parsedContent = DecisionContentSchema.safeParse(artifact.content);
  const content: Partial<DecisionContent> = parsedContent.success
    ? parsedContent.data
    : ((artifact.content ?? {}) as Partial<DecisionContent>);
  if (typeof content.decisionId === "string" && content.decisionId.trim() && content.decisionId !== record.decisionId) {
    return null;
  }
  const options = Array.isArray(record.options) ? record.options : [];
  if (!record.decisionId || options.length === 0) return null;
  const title = record.title?.trim() || content.title?.trim() || artifact.title || record.decisionId;
  const context = record.context ?? content.context ?? "";
  const stakes = record.stakes ?? content.stakes;
  return { decisionId: record.decisionId, title, context, stakes, options };
}

function indexDecisionsByArtifactAndId(rawDecisions: unknown[]): {
  byDecisionId: Map<string, DecisionRecord>;
  byArtifactId: Map<string, DecisionRecord>;
} {
  const byDecisionId = new Map<string, DecisionRecord>();
  const byArtifactId = new Map<string, DecisionRecord>();
  for (const item of rawDecisions) {
    const rec = parseDecisionRecord(item);
    if (!rec) continue;
    byDecisionId.set(rec.decisionId, rec);
    byArtifactId.set(rec.artifactId, rec);
  }
  return { byDecisionId, byArtifactId };
}

function findMatchingDecisionRecord(
  artifact: Artifact,
  byDecisionId: Map<string, DecisionRecord>,
  byArtifactId: Map<string, DecisionRecord>,
): DecisionRecord | undefined {
  const contentDecisionId = typeof (artifact.content as { decisionId?: unknown })?.decisionId === "string"
    ? (artifact.content as { decisionId: string }).decisionId
    : undefined;
  return (contentDecisionId ? byDecisionId.get(contentDecisionId) : undefined)
    ?? byArtifactId.get(artifact.id)
    ?? byDecisionId.get(artifact.id);
}

async function discoverDecisions(
  io: DecideIo,
  target: DaemonTarget,
  requestedId?: string,
): Promise<{ ok: true; lookup: CandidateLookup } | { ok: false; message: string }> {
  const sessionsRes = await io.fetch(`${target.base}/api/active-sessions`, {
    headers: target.headers,
    redirect: "error",
  }).catch(() => null);
  if (!sessionsRes) return { ok: false, message: "Couldn't reach the deepPairing daemon." };
  if (!sessionsRes.ok) {
    const errBody = await sessionsRes.json().catch(() => ({})) as { error?: unknown; message?: unknown };
    const detail = typeof errBody.message === "string" ? errBody.message : typeof errBody.error === "string" ? errBody.error : `HTTP ${sessionsRes.status}`;
    return { ok: false, message: `The daemon refused active-sessions (${safeText(detail)}).` };
  }
  const sessionsPayload = await sessionsRes.json().catch(() => null) as { sessions?: unknown; unverifiedSessions?: unknown } | null;
  if (!sessionsPayload || !Array.isArray(sessionsPayload.sessions)) {
    return { ok: false, message: "The daemon returned an unreadable active-sessions payload." };
  }
  const sessions = sessionsPayload.sessions.filter((s): s is ActiveSessionEntry =>
    !!s && typeof s === "object" && typeof (s as { sessionId?: unknown }).sessionId === "string");

  const open: OpenDecisionCard[] = [];
  const pendingStanceRecoveries: PendingStanceRecovery[] = [];
  const failedSessions: FailedSessionRead[] = [];
  if (Array.isArray(sessionsPayload.unverifiedSessions)) {
    for (const rawUnverified of sessionsPayload.unverifiedSessions) {
      if (!rawUnverified || typeof rawUnverified !== "object") continue;
      const entry = rawUnverified as { sessionId?: unknown; code?: unknown };
      const sid = typeof entry.sessionId === "string" && entry.sessionId.trim() ? entry.sessionId : "(unverified session)";
      const detail = typeof entry.code === "string" && entry.code.trim() ? entry.code.trim() : "marker unverified";
      failedSessions.push({ sessionId: sid, reason: `unverified (${detail})` });
    }
  }
  let closedMatch: ClosedDecisionMatch | undefined;
  let invalidMatch: { sessionId: string; id: string; reason: string } | undefined;

  for (const session of sessions) {
    const stateRes = await io.fetch(`${target.base}/api/state`, {
      headers: { ...target.headers, "X-Session-Id": session.sessionId },
      redirect: "error",
    }).catch(() => null);
    if (!stateRes) {
      failedSessions.push({ sessionId: session.sessionId, label: session.label, title: session.title, reason: "network error" });
      continue;
    }
    if (!stateRes.ok) {
      failedSessions.push({ sessionId: session.sessionId, label: session.label, title: session.title, reason: `HTTP ${stateRes.status}` });
      continue;
    }
    const state = await stateRes.json().catch(() => null) as DaemonStatePayload | null;
    if (!state || !Array.isArray(state.artifacts)) {
      failedSessions.push({ sessionId: session.sessionId, label: session.label, title: session.title, reason: "invalid state payload" });
      continue;
    }
    if (state.sessionId !== session.sessionId) {
      failedSessions.push({
        sessionId: session.sessionId,
        label: session.label,
        title: session.title,
        reason: state.sessionId == null ? "session unavailable (evicted or closed)" : `unexpected session (${String(state.sessionId)})`,
      });
      continue;
    }
    const rawDecisions = Array.isArray(state.decisions) ? state.decisions : [];
    const { byDecisionId, byArtifactId } = indexDecisionsByArtifactAndId(rawDecisions);
    const parsedArtifacts = state.artifacts.map(normalizeArtifact).filter((a): a is Artifact => a !== null);
    const parsedComments = Array.isArray(state.comments)
      ? state.comments.filter((cm): cm is StateCommentSummary => !!cm && typeof cm === "object")
      : [];
    const artifactsById = new Map(parsedArtifacts.map((a) => [a.id, a]));

    if (requestedId !== undefined && !invalidMatch) {
      const targetRecord = byDecisionId.get(requestedId) ?? byArtifactId.get(requestedId);
      if (targetRecord) {
        const targetArt = artifactsById.get(targetRecord.artifactId);
        if (!targetArt) {
          invalidMatch = { sessionId: session.sessionId, id: requestedId, reason: `Decision "${requestedId}" has no backing decision artifact.` };
        } else if (targetArt.type !== "decision") {
          invalidMatch = { sessionId: session.sessionId, id: requestedId, reason: `Decision "${requestedId}" points to a "${targetArt.type}" artifact instead of a decision card.` };
        }
      }
    }

    for (const artifact of parsedArtifacts) {
      if (artifact.type !== "decision") continue;
      const record = findMatchingDecisionRecord(artifact, byDecisionId, byArtifactId);
      const card = extractVerifiedCardContent(artifact, record);
      if (!card) {
        const contentDecisionId = typeof (artifact.content as { decisionId?: unknown })?.decisionId === "string"
          ? (artifact.content as { decisionId: string }).decisionId
          : undefined;
        if (requestedId !== undefined && !invalidMatch && (contentDecisionId === requestedId || artifact.id === requestedId)) {
          invalidMatch = { sessionId: session.sessionId, id: requestedId, reason: `Decision card "${requestedId}" has no active decision record backing it.` };
        }
        continue;
      }

      const isTarget = requestedId !== undefined &&
        (card.decisionId === requestedId || artifact.id === requestedId);
      const alreadyAnswered = !!record?.response?.optionId;
      const answerable = !isClosedArtifactStatus(artifact.status) && decisionCanAcceptAnswer(artifact.status);

      const rej = record?.rejection;
      if (artifact.status === "rejected" && rej?.stancePending === true && rej.requestId) {
        const historyLinked = (artifact.statusHistory ?? []).some(
          (h) => h.status === "rejected" && h.feedbackCommentId === rej.feedbackCommentId,
        );
        const commentLinked = parsedComments.some(
          (cm) =>
            cm.id === rej.feedbackCommentId &&
            cm.target?.artifactId === artifact.id &&
            cm.verdictFeedback === true &&
            cm.content === rej.feedback,
        );
        if (historyLinked && commentLinked) {
          pendingStanceRecoveries.push({
            sessionId: session.sessionId,
            sessionLabel: session.label,
            sessionTitle: session.title,
            artifact,
            decisionId: card.decisionId,
            title: card.title,
            requestId: rej.requestId,
            feedbackCommentId: rej.feedbackCommentId,
            feedback: rej.feedback,
            ...(rej.concept ? { concept: rej.concept } : {}),
          });
          continue;
        }
      }

      if (alreadyAnswered || !answerable) {
        if (isTarget && !closedMatch) {
          const chosen = alreadyAnswered
            ? card.options.find((o) => o.id === record?.response?.optionId)?.title ?? record?.response?.optionId
            : undefined;
          closedMatch = {
            sessionId: session.sessionId,
            decisionId: card.decisionId,
            title: card.title,
            status: artifact.status,
            ...(chosen ? { selectedOptionTitle: chosen } : {}),
          };
        }
        continue;
      }

      open.push({
        sessionId: session.sessionId,
        sessionLabel: session.label,
        sessionTitle: session.title,
        artifact,
        decisionId: card.decisionId,
        title: card.title,
        context: card.context,
        stakes: card.stakes,
        options: card.options,
      });
    }
  }

  return {
    ok: true,
    lookup: {
      open,
      pendingStanceRecoveries,
      failedSessions,
      ...(closedMatch ? { closedMatch } : {}),
      ...(invalidMatch ? { invalidMatch } : {}),
    },
  };
}

function formatSessionTag(card: Pick<OpenDecisionCard, "sessionId" | "sessionLabel" | "sessionTitle">): string {
  const label = card.sessionLabel?.trim() || card.sessionTitle?.trim();
  return label ? `${singleLineText(label)} (${singleLineText(card.sessionId)})` : singleLineText(card.sessionId);
}

function formatFailedSessionsSummary(failedSessions: readonly FailedSessionRead[]): string {
  return failedSessions
    .map((f) => `${formatSessionTag({ sessionId: f.sessionId, sessionLabel: f.label, sessionTitle: f.title })}: ${singleLineText(f.reason)}`)
    .join("; ");
}

function renderCard(card: OpenDecisionCard, projectRoot: string, c: ReturnType<typeof color>): string {
  const lines: string[] = [];
  const stakesBadge = card.stakes === "high" ? ` ${c.yellow("[HIGH STAKES]")}` : card.stakes === "medium" ? ` ${c.cyan("[MEDIUM STAKES]")}` : "";
  lines.push("");
  lines.push(`${c.bold(singleLineText(card.title))}${stakesBadge}`);
  lines.push(c.dim(`  Project: ${singleLineText(path.basename(projectRoot))}  •  Session: ${formatSessionTag(card)}  •  ID: ${singleLineText(card.decisionId)}`));
  if (card.context.trim() && card.context.trim() !== card.title.trim()) {
    lines.push("");
    for (const line of safeText(card.context.trim()).split("\n")) {
      lines.push(`  ${line}`);
    }
  }
  lines.push("");
  card.options.forEach((opt, idx) => {
    const rec = opt.recommendation ? ` ${c.green("(recommended)")}` : "";
    lines.push(`  ${c.bold(`[${idx + 1}] ${singleLineText(opt.title)}`)}${rec}`);
    if (opt.description?.trim()) lines.push(`      ${singleLineText(opt.description.trim())}`);
    if (opt.concept?.name?.trim()) lines.push(c.dim(`      Concept: ${singleLineText(opt.concept.name.trim())}`));
    if (opt.pros?.length) lines.push(c.green(`      Pros: ${opt.pros.map((p) => singleLineText(p)).join("; ")}`));
    if (opt.cons?.length) lines.push(c.red(`      Cons: ${opt.cons.map((con) => singleLineText(con)).join("; ")}`));
  });
  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function selectCard(
  lookup: CandidateLookup,
  requestedId: string | undefined,
  io: DecideIo,
  c: ReturnType<typeof color>,
): Promise<{ selected?: CandidateChoice; code: number }> {
  const { open: cards, pendingStanceRecoveries, failedSessions, closedMatch, invalidMatch } = lookup;

  if (requestedId !== undefined) {
    const match = cards.find((card) => card.decisionId === requestedId || card.artifact.id === requestedId);
    if (match) return { selected: { kind: "open", card: match }, code: 0 };
    const recovery = pendingStanceRecoveries.find((r) => r.decisionId === requestedId || r.artifact.id === requestedId);
    if (recovery) return { selected: { kind: "recovery", recovery }, code: 0 };
    if (closedMatch) {
      if (closedMatch.selectedOptionTitle) {
        io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(closedMatch.decisionId)}" was already resolved (${singleLineText(closedMatch.selectedOptionTitle)}).\n`);
      } else {
        const statusDesc = decisionCanAcceptAnswer(closedMatch.status)
          ? closedMatch.status
          : nonAnswerableVerb(closedMatch.status as Parameters<typeof nonAnswerableVerb>[0]);
        io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(closedMatch.decisionId)}" is already ${singleLineText(statusDesc)} and can no longer be answered.\n`);
      }
      return { code: 1 };
    }
    if (invalidMatch) {
      io.writeErr(`  ${c.red("✗")} ${singleLineText(invalidMatch.reason)}\n`);
      return { code: 1 };
    }
    const failedNote = failedSessions.length > 0
      ? ` Unreadable sessions: ${formatFailedSessionsSummary(failedSessions)}.`
      : "";
    io.writeErr(`  ${c.red("✗")} No open decision card matching "${singleLineText(requestedId)}" was found in active sessions.${failedNote}\n`);
    return { code: 1 };
  }

  if (failedSessions.length > 0) {
    io.writeErr(`  ${c.yellow("!")} Incomplete discovery — could not read state for ${failedSessions.length} active session(s): ${formatFailedSessionsSummary(failedSessions)}.\n`);
  }

  const candidates: CandidateChoice[] = [
    ...cards.map((card): CandidateChoice => ({ kind: "open", card })),
    ...pendingStanceRecoveries.map((recovery): CandidateChoice => ({ kind: "recovery", recovery })),
  ];

  if (candidates.length === 0) {
    if (failedSessions.length > 0) {
      io.writeErr(`  ${c.red("✗")} Could not verify whether open decision cards exist because session discovery was incomplete.\n`);
      return { code: 1 };
    }
    io.write("  No open decision cards found for this project.\n");
    return { code: 0 };
  }
  if (candidates.length === 1 && failedSessions.length === 0) return { selected: candidates[0], code: 0 };

  io.write(`\n  Open decision cards (${candidates.length}${failedSessions.length > 0 ? ", partial discovery" : ""}):\n`);
  candidates.forEach((item, idx) => {
    if (item.kind === "open") {
      const card = item.card;
      const stakes = card.stakes === "high" ? ` ${c.yellow("[high]")}` : "";
      io.write(`  [${idx + 1}] ${singleLineText(card.title)}${stakes}  (${singleLineText(card.decisionId)} • ${formatSessionTag(card)})\n`);
    } else {
      const r = item.recovery;
      io.write(`  [${idx + 1}] ${singleLineText(r.title)} ${c.yellow("[pending stance save]")}  (${singleLineText(r.decisionId)} • ${formatSessionTag(r)})\n`);
    }
  });
  const choice = (await io.readLine(`  Select card (1–${candidates.length}, or q to cancel): `))?.trim() ?? "";
  if (!choice || choice.toLowerCase() === "q") {
    io.writeErr("  Cancelled. Nothing was changed.\n");
    return { code: 1 };
  }
  const index = /^\d+$/.test(choice) ? Number.parseInt(choice, 10) : 0;
  if (index < 1 || index > candidates.length) {
    io.writeErr(`  ${c.red("✗")} Invalid selection "${singleLineText(choice)}". Nothing was changed.\n`);
    return { code: 1 };
  }
  return { selected: candidates[index - 1], code: 0 };
}

function extractServerMessage(body: unknown): string | null {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) return safeText(rec.message);
    if (typeof rec.error === "string" && rec.error.trim()) return safeText(rec.error);
  }
  return null;
}

function readServerError(body: unknown, status: number, fallbackVerb: string): string {
  return extractServerMessage(body) ?? `The daemon refused to ${fallbackVerb} (${status}).`;
}

async function readCardState(
  io: DecideIo,
  target: DaemonTarget,
  card: OpenDecisionCard,
): Promise<{ ok: true; artifact?: Artifact; record?: DecisionRecord; comments: StateCommentSummary[] } | { ok: false }> {
  const res = await io.fetch(`${target.base}/api/state`, {
    headers: { ...target.headers, "X-Session-Id": card.sessionId },
    redirect: "error",
  }).catch(() => null);
  if (!res?.ok) return { ok: false };
  const state = await res.json().catch(() => null) as DaemonStatePayload | null;
  if (!state || state.sessionId !== card.sessionId || !Array.isArray(state.artifacts)) return { ok: false };
  const artifacts = state.artifacts.map(normalizeArtifact).filter((a): a is Artifact => a !== null);
  const { byDecisionId, byArtifactId } = indexDecisionsByArtifactAndId(Array.isArray(state.decisions) ? state.decisions : []);
  const artifact = artifacts.find((a) => a.id === card.artifact.id);
  const record = byDecisionId.get(card.decisionId) ?? byArtifactId.get(card.artifact.id);
  const comments = Array.isArray(state.comments)
    ? state.comments.filter((cm): cm is StateCommentSummary => !!cm && typeof cm === "object")
    : [];
  return { ok: true, artifact, record, comments };
}

interface RejectReceipt {
  status?: unknown;
  code?: unknown;
  error?: unknown;
  decisionId?: unknown;
  artifactId?: unknown;
  requestId?: unknown;
  feedbackCommentId?: unknown;
  stancePending?: unknown;
  /** #866 slice 2 — the stance's aliases once `--also` names were saved. */
  aliases?: unknown;
  /** #866 slice 2 — why `--also` names weren't saved (the reject stands). */
  aliasesNotSaved?: unknown;
  /** #866 slice 2 review — a retry of a reject already recorded: the names'
   *  outcome belongs to the earlier attempt and isn't known here. */
  aliasesUnconfirmed?: unknown;
}

interface PickReceipt {
  status?: unknown;
  code?: unknown;
  error?: unknown;
  decisionId?: unknown;
  artifactId?: unknown;
  optionId?: unknown;
  requestId?: unknown;
  alreadyResolved?: unknown;
  resolution?: { optionId?: unknown; requestId?: unknown };
}

function rejectReceiptMatches(
  body: RejectReceipt | null,
  card: Pick<OpenDecisionCard, "decisionId" | "artifact">,
  expectedCommentId: string,
  requestId: string,
): boolean {
  return !!body &&
    body.status === "rejected" &&
    !body.stancePending &&
    body.decisionId === card.decisionId &&
    body.artifactId === card.artifact.id &&
    body.requestId === requestId &&
    body.feedbackCommentId === expectedCommentId;
}

function pickReceiptMatches(
  body: PickReceipt | null,
  card: Pick<OpenDecisionCard, "decisionId" | "artifact">,
  chosenOption: DecisionOption,
  requestId: string,
): boolean {
  if (!body || body.status !== "resolved") return false;
  if (body.decisionId !== card.decisionId || body.artifactId !== card.artifact.id) return false;
  if (body.alreadyResolved) {
    return body.resolution?.requestId === requestId &&
      (!body.resolution?.optionId || body.resolution.optionId === chosenOption.id);
  }
  return body.requestId === requestId && (!body.optionId || body.optionId === chosenOption.id);
}

async function reconcilePickOutcome(
  io: DecideIo,
  target: DaemonTarget,
  card: OpenDecisionCard,
  chosenOption: DecisionOption,
  rawReasoning: string,
  requestId: string,
  c: ReturnType<typeof color>,
): Promise<number> {
  const snapshot = await readCardState(io, target, card);
  if (!snapshot.ok) {
    io.writeErr(
      `  ${c.red("✗")} Outcome unknown: the daemon's response was lost and readback failed. ` +
      "Check the companion UI or re-run `deeppairing decide` before retrying.\n",
    );
    return 1;
  }
  const resp = snapshot.record?.response;
  const pickedId = resp?.optionId;
  if (
    pickedId === chosenOption.id &&
    resp?.requestId === requestId &&
    (resp?.reasoning ?? "") === rawReasoning &&
    snapshot.artifact?.status === "approved"
  ) {
    io.write(`  ${c.green("✓")} Verified committed: decided "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}) → ${singleLineText(chosenOption.title)}.\n`);
    return 0;
  }
  if (pickedId === chosenOption.id && !resp?.requestId) {
    io.writeErr(
      `  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" was resolved to "${singleLineText(chosenOption.title)}" elsewhere without request fencing (pre-upgrade daemon or external caller); your fenced pick could not be verified.\n`,
    );
    return 1;
  }
  if (pickedId) {
    const winnerTitle = card.options.find((o) => o.id === pickedId)?.title ?? pickedId;
    io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" was resolved to "${singleLineText(winnerTitle)}" elsewhere; your pick was not applied.\n`);
    return 1;
  }
  if (snapshot.artifact && (isClosedArtifactStatus(snapshot.artifact.status) || !decisionCanAcceptAnswer(snapshot.artifact.status))) {
    io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" is now ${singleLineText(snapshot.artifact.status)}; your pick was not applied.\n`);
    return 1;
  }
  io.writeErr(
    `  ${c.red("✗")} Outcome unknown: couldn't confirm whether your pick was committed ` +
    "(the daemon's answer was lost and the card still appears pending). Refresh before retrying.\n",
  );
  return 1;
}

async function reconcileRejectOutcome(
  io: DecideIo,
  target: DaemonTarget,
  card: Pick<OpenDecisionCard, "sessionId" | "artifact" | "decisionId" | "title" | "options">,
  expectedCommentId: string,
  expectedFeedback: string,
  requestId: string,
  c: ReturnType<typeof color>,
): Promise<number> {
  const snapshot = await readCardState(io, target, { ...card, context: "" });
  if (!snapshot.ok) {
    io.writeErr(
      `  ${c.red("✗")} Outcome unknown: the daemon's response was lost and readback failed. ` +
      "Check the companion UI or re-run `deeppairing decide` before retrying.\n",
    );
    return 1;
  }
  const art = snapshot.artifact;
  const historyLinked = !!art && (art.statusHistory ?? []).some(
    (h) => h.status === "rejected" && h.feedbackCommentId === expectedCommentId,
  );
  const linkedCommentPresent = snapshot.comments.some(
    (cm) =>
      cm.id === expectedCommentId &&
      cm.target?.artifactId === card.artifact.id &&
      cm.verdictFeedback === true &&
      cm.content === expectedFeedback,
  );
  const rej = snapshot.record?.rejection;
  const recordMatches = !!rej &&
    rej.feedbackCommentId === expectedCommentId &&
    rej.requestId === requestId &&
    rej.feedback === expectedFeedback;
  const matchedThisAttempt = !!art && art.status === "rejected" && historyLinked && linkedCommentPresent && recordMatches;
  if (matchedThisAttempt) {
    if (rej.stanceCollision) {
      io.writeErr(
        `  ${c.red("✗")} Decision rejection was saved for "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}), ` +
        `but saving the remembered stance collided with an existing stance for "${singleLineText(rej.stanceCollision.title)}".\n`,
      );
      return 1;
    }
    if (rej.stancePending) {
      io.writeErr(
        `  ${c.yellow("!")} Decision rejection was saved for "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}), but saving the remembered stance is still pending. ` +
        `Re-run \`deeppairing decide ${singleLineText(card.decisionId)}\` to finish saving the stance.\n`,
      );
      return 1;
    }
    io.write(`  ${c.green("✓")} Verified committed: rejected decision card "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}).\n`);
    return 0;
  }
  const pickedId = snapshot.record?.response?.optionId;
  if (pickedId) {
    const winnerTitle = card.options.find((o) => o.id === pickedId)?.title ?? pickedId;
    io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" was resolved to "${singleLineText(winnerTitle)}" instead; your rejection was not recorded.\n`);
    return 1;
  }
  if (art && art.status === "rejected" && recordMatches) {
    io.writeErr(`  ${c.red("✗")} Outcome unknown: rejection status is present without complete 3-way feedback/record linkage.\n`);
    return 1;
  }
  if (art && art.status === "rejected" && snapshot.record?.rejection) {
    io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" was rejected elsewhere (not by this attempt).\n`);
    return 1;
  }
  if (art && art.status === "rejected") {
    io.writeErr(`  ${c.red("✗")} Outcome unknown: rejection state on disk is incomplete (missing linked feedback/decision record).\n`);
    return 1;
  }
  if (art && (isClosedArtifactStatus(art.status) || !decisionCanAcceptAnswer(art.status))) {
    io.writeErr(`  ${c.red("✗")} Decision "${singleLineText(card.decisionId)}" is now ${singleLineText(art.status)}; your rejection was not recorded.\n`);
    return 1;
  }
  io.writeErr(
    `  ${c.red("✗")} Outcome unknown: couldn't confirm whether the rejection went through ` +
    "(the daemon's answer was lost and the card still appears pending). Refresh before retrying.\n",
  );
  return 1;
}

async function runPendingStanceRecovery(
  recovery: PendingStanceRecovery,
  target: DaemonTarget,
  io: DecideIo,
  c: ReturnType<typeof color>,
): Promise<number> {
  io.write(`\n  ${c.yellow("Pending remembered stance recovery")}\n`);
  io.write(`  Reject card:       "${singleLineText(recovery.title)}" (${singleLineText(recovery.decisionId)})\n`);
  io.write(`  Reason:            "${singleLineText(recovery.feedback)}"\n`);
  const artContent = recovery.artifact.content as { context?: string; title?: string } | null;
  const effectiveConcept = recovery.concept || artContent?.title?.trim() || artContent?.context?.trim() || recovery.artifact.title;
  if (effectiveConcept) {
    io.write(`  Remembered stance: "${singleLineText(effectiveConcept)}" (saved rejection still owes this ledger entry)\n`);
  }
  const confirm = (await io.readLine(`  Type ${c.bold("recover")} to save the remembered stance: `))?.trim();
  if (confirm !== "recover") {
    io.writeErr("  Not confirmed. Remembered stance was not written.\n");
    return 1;
  }

  const res = await io.fetch(`${target.base}/api/decisions/${encodeURIComponent(recovery.decisionId)}/reject`, {
    method: "POST",
    headers: { ...target.headers, "X-Session-Id": recovery.sessionId },
    redirect: "error",
    body: JSON.stringify({
      feedback: recovery.feedback,
      ...(recovery.concept ? { concept: recovery.concept } : {}),
      requestId: recovery.requestId,
    }),
  }).catch(() => null);
  const recoveryCard = {
    sessionId: recovery.sessionId,
    artifact: recovery.artifact,
    decisionId: recovery.decisionId,
    title: recovery.title,
    options: [],
  };
  if (!res) {
    return reconcileRejectOutcome(io, target, recoveryCard, recovery.feedbackCommentId, recovery.feedback, recovery.requestId, c);
  }
  const body = await res.json().catch(() => null) as RejectReceipt | null;
  if (res.ok) {
    if (rejectReceiptMatches(body, recoveryCard, recovery.feedbackCommentId, recovery.requestId)) {
      io.write(`  ${c.green("✓")} Saved pending remembered stance for "${singleLineText(recovery.title)}" (${singleLineText(recovery.decisionId)}).\n`);
      return 0;
    }
    return reconcileRejectOutcome(io, target, recoveryCard, recovery.feedbackCommentId, recovery.feedback, recovery.requestId, c);
  }
  if (res.status === 404 && body?.code !== "decision_not_in_session") {
    io.writeErr(
      `  ${c.red("✗")} The running daemon does not support fenced card rejection (/api/decisions/${singleLineText(recovery.decisionId)}/reject returned 404). Restart or upgrade the daemon.\n`,
    );
    return 1;
  }
  if (res.status >= 500 && !extractServerMessage(body) && !body?.stancePending) {
    return reconcileRejectOutcome(io, target, recoveryCard, recovery.feedbackCommentId, recovery.feedback, recovery.requestId, c);
  }
  io.writeErr(`  ${c.red("✗")} ${readServerError(body, res.status, "save the remembered stance")}\n`);
  return 1;
}

/**
 * Interactive terminal decision picker (`deeppairing decide [decisionId]`).
 * Returns the process exit code and never throws on expected refusals.
 */
export async function runDecideCommand(rawArgs: readonly string[], io: DecideIo): Promise<number> {
  const c = color(io.env);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    io.writeErr(
      "  Usage: deeppairing decide [decisionId] [--also \"<other name>\"]...\n" +
      "  Interactive only: inspect open option cards on the running daemon and pick an option or reject a card.\n" +
      "  --also (repeatable) names the rejected approach in other words when you reject a card: saved as aliases on\n" +
      "  its stance. An alias never refuses: a matching proposal gets a note, and a matching edit can prompt you.\n",
    );
    return 0;
  }

  // #866 slice 2 — `--also <alias>`: the only flag; everything else is
  // refused as before. Checked (same rules as `stance alias add`) before any
  // prompt, so a bad name changes nothing.
  const { rest: args, also, missing } = extractAlsoFlags(rawArgs);
  const refusal = decideSafetyRefusal(args, io);
  if (refusal) {
    io.writeErr(`  ${c.red("✗")} Nothing was decided. ${refusal}\n`);
    return 1;
  }
  if (missing) {
    io.writeErr(`  ${c.red("✗")} Nothing was decided. --also needs a name after it.\n`);
    return 1;
  }
  let aliasNames: string[] = [];
  if (also.length > 0) {
    const v = validateStanceAliasEdit([], also);
    if (!v.ok) {
      io.writeErr(`  ${c.red("✗")} Nothing was decided. ${singleLineText(v.error)}\n`);
      return 1;
    }
    const seen = new Set<string>();
    aliasNames = v.add.filter((a) => !seen.has(a.toLowerCase()) && !!seen.add(a.toLowerCase()));
  }

  if (args.length > 1 || (args.length === 1 && !args[0]?.trim())) {
    io.writeErr("  Usage: deeppairing decide [decisionId] [--also \"<other name>\"]...\n");
    return 1;
  }
  const requestedId = args[0]?.trim();

  const target = daemonTarget(io);
  if (!target) {
    io.writeErr(`  ${c.red("✗")} The deepPairing daemon for this project isn't running (no daemon.json with a token).\n`);
    return 1;
  }

  const discovery = await discoverDecisions(io, target, requestedId);
  if (!discovery.ok) {
    io.writeErr(`  ${c.red("✗")} ${discovery.message}\n`);
    return 1;
  }

  const selection = await selectCard(discovery.lookup, requestedId, io, c);
  if (!selection.selected) return selection.code;
  if (selection.selected.kind === "recovery" && aliasNames.length > 0) {
    io.writeErr(`  ${c.red("✗")} Nothing was changed. --also names other words for a new card rejection; it doesn't apply to finishing a pending stance. Add them later with \`deeppairing stance alias <id> add <alias>\`.\n`);
    return 1;
  }
  if (selection.selected.kind === "recovery") {
    return runPendingStanceRecovery(selection.selected.recovery, target, io, c);
  }
  const card = selection.selected.card;

  io.write(renderCard(card, io.projectRoot, c));
  const action = (await io.readLine(`  Pick option (1–${card.options.length}), r to reject card, or q to cancel: `))?.trim() ?? "";
  if (!action || action.toLowerCase() === "q") {
    io.writeErr("  Cancelled. Nothing was changed.\n");
    return 1;
  }

  const sessionHeaders = { ...target.headers, "X-Session-Id": card.sessionId };

  if (aliasNames.length > 0 && action.toLowerCase() !== "r") {
    io.writeErr(`  ${c.red("✗")} Nothing was decided. --also names other words for a rejected card; it doesn't apply to picking an option.\n`);
    return 1;
  }

  if (action.toLowerCase() === "r") {
    const rawFeedback = (await io.readLine(`  Reason for rejecting this card (${MIN_FEEDBACK}–${MAX_FEEDBACK} characters): `))?.trim() ?? "";
    if (rawFeedback.length < MIN_FEEDBACK || rawFeedback.length > MAX_FEEDBACK) {
      io.writeErr(`  ${c.red("✗")} A rejection reason of ${MIN_FEEDBACK}–${MAX_FEEDBACK} characters is required. Nothing was rejected.\n`);
      return 1;
    }
    const rawConcept = (await io.readLine("  Concept label to remember (Enter to use card title/context): "))?.trim() ?? "";
    if (rawConcept.length > MAX_CONCEPT) {
      io.writeErr(`  ${c.red("✗")} Concept label must be at most ${MAX_CONCEPT} characters. Nothing was rejected.\n`);
      return 1;
    }
    const artContent = card.artifact.content as { context?: string; title?: string } | null;
    const fallbackConcept = artContent?.title?.trim() || artContent?.context?.trim() || card.artifact.title;
    const effectiveConcept = rawConcept || fallbackConcept;
    io.write(`\n  Reject card:       "${singleLineText(card.title)}" (${singleLineText(card.decisionId)})\n`);
    io.write(`  Reason:            "${singleLineText(rawFeedback)}"\n`);
    if (effectiveConcept) {
      io.write(
        `  Remembered stance: "${singleLineText(effectiveConcept)}"` +
        `${rawConcept ? " (blocks future re-proposals)" : " (default from card — will be remembered to block re-proposals)"}\n`,
      );
    }
    if (aliasNames.length > 0) {
      io.write(`  Other names:       ${aliasNames.map((a) => `"${singleLineText(a)}"`).join(", ")} (never refuses: a matching proposal gets a note, a matching edit can prompt you)\n`);
    }
    const confirm = (await io.readLine(`  Type ${c.bold("reject")} to confirm: `))?.trim();
    if (confirm !== "reject") {
      io.writeErr("  Not confirmed. Nothing was rejected.\n");
      return 1;
    }

    const requestId = randomUUID().toLowerCase();
    const expectedCommentId = `cmt_dec_rej_${requestId}`;
    const res = await io.fetch(`${target.base}/api/decisions/${encodeURIComponent(card.decisionId)}/reject`, {
      method: "POST",
      headers: sessionHeaders,
      redirect: "error",
      body: JSON.stringify({
        feedback: rawFeedback,
        ...(rawConcept ? { concept: rawConcept } : {}),
        reviewedRevision: card.artifact.updatedAt,
        requestId,
        ...(aliasNames.length > 0 ? { aliases: aliasNames } : {}),
      }),
    }).catch(() => null);
    // #866 slice 2 review — the card's outcome and its names' outcome are
    // reported separately. Saved names are listed; names the daemon reports
    // unsaved say why; anything else (a lost response confirmed by readback,
    // an older daemon that ignores `aliases`, a retry) says the names'
    // outcome is unknown and how to check.
    const unknownNames = () => {
      if (aliasNames.length === 0) return;
      io.writeErr(
        `  ${c.yellow("!")} Whether the other names (${aliasNames.map((a) => `"${singleLineText(a)}"`).join(", ")}) were saved is unknown. ` +
        "Check with `deeppairing stance list`; add any missing with `deeppairing stance alias <id> add <alias>`.\n",
      );
    };
    const reportAliasOutcome = (body: RejectReceipt | null) => {
      if (aliasNames.length === 0) return;
      if (typeof body?.aliasesNotSaved === "string") {
        io.writeErr(`  ${c.yellow("!")} The other names were not saved. ${singleLineText(body.aliasesNotSaved)}\n`);
      } else if (Array.isArray(body?.aliases)) {
        io.write(`  Aliases (ask): ${body.aliases.filter((a): a is string => typeof a === "string").map((a) => `"${singleLineText(a)}"`).join(", ")}\n`);
      } else {
        unknownNames();
      }
    };
    const reconciled = (code: number) => {
      if (code === 0) unknownNames();
      return code;
    };
    if (!res) {
      return reconciled(await reconcileRejectOutcome(io, target, card, expectedCommentId, rawFeedback, requestId, c));
    }
    const body = await res.json().catch(() => null) as RejectReceipt | null;
    if (res.ok) {
      if (rejectReceiptMatches(body, card, expectedCommentId, requestId)) {
        io.write(`  ${c.green("✓")} Rejected decision card "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}).\n`);
        reportAliasOutcome(body);
        return 0;
      }
      return reconciled(await reconcileRejectOutcome(io, target, card, expectedCommentId, rawFeedback, requestId, c));
    }
    if (res.status === 404 && body?.code !== "decision_not_in_session") {
      io.writeErr(
        `  ${c.red("✗")} The running daemon does not support fenced card rejection (/api/decisions/${singleLineText(card.decisionId)}/reject returned 404). Restart or upgrade the daemon, or reject in the companion UI.\n`,
      );
      return 1;
    }
    if (res.status >= 500 && !extractServerMessage(body) && !body?.stancePending) {
      return reconciled(await reconcileRejectOutcome(io, target, card, expectedCommentId, rawFeedback, requestId, c));
    }
    io.writeErr(`  ${c.red("✗")} ${readServerError(body, res.status, "reject this card")}\n`);
    if (aliasNames.length > 0 && body?.stancePending) {
      io.writeErr(`  ${c.yellow("!")} The other names were not saved (the stance itself is still pending). Once it is, add them with \`deeppairing stance alias <id> add <alias>\`.\n`);
    }
    return 1;
  }

  const optIndex = /^\d+$/.test(action) ? Number.parseInt(action, 10) : 0;
  if (optIndex < 1 || optIndex > card.options.length) {
    io.writeErr(`  ${c.red("✗")} Invalid choice "${singleLineText(action)}". Nothing was decided.\n`);
    return 1;
  }
  const chosenOption = card.options[optIndex - 1]!;

  const rawReasoning = (await io.readLine("  Optional reasoning note (Enter to skip): "))?.trim() ?? "";
  if (rawReasoning.length > MAX_REASONING) {
    io.writeErr(`  ${c.red("✗")} Reasoning note must be at most ${MAX_REASONING} characters. Nothing was decided.\n`);
    return 1;
  }

  io.write(`\n  Selected: [${optIndex}] ${singleLineText(chosenOption.title)} (${singleLineText(chosenOption.id)})\n`);
  if (rawReasoning) io.write(`  Reasoning: "${singleLineText(rawReasoning)}"\n`);
  const confirm = (await io.readLine(`  Type ${c.bold("decide")} to confirm: `))?.trim();
  if (confirm !== "decide") {
    io.writeErr("  Not confirmed. Nothing was decided.\n");
    return 1;
  }

  const requestId = randomUUID().toLowerCase();
  const res = await io.fetch(`${target.base}/api/decisions/${encodeURIComponent(card.decisionId)}/pick`, {
    method: "POST",
    headers: sessionHeaders,
    redirect: "error",
    body: JSON.stringify({
      optionId: chosenOption.id,
      ...(rawReasoning ? { reasoning: rawReasoning } : {}),
      reviewedRevision: card.artifact.updatedAt,
      requestId,
    }),
  }).catch(() => null);
  if (!res) {
    return reconcilePickOutcome(io, target, card, chosenOption, rawReasoning, requestId, c);
  }
  const body = await res.json().catch(() => null) as PickReceipt | null;
  if (res.ok) {
    if (pickReceiptMatches(body, card, chosenOption, requestId)) {
      io.write(`  ${c.green("✓")} Decided "${singleLineText(card.title)}" (${singleLineText(card.decisionId)}) → ${singleLineText(chosenOption.title)}.\n`);
      return 0;
    }
    return reconcilePickOutcome(io, target, card, chosenOption, rawReasoning, requestId, c);
  }
  if (res.status === 404 && body?.code !== "decision_not_in_session") {
    io.writeErr(
      `  ${c.red("✗")} The running daemon does not support fenced terminal picks (/api/decisions/${singleLineText(card.decisionId)}/pick returned 404). Restart or upgrade the daemon, or decide in the companion UI.\n`,
    );
    return 1;
  }
  if (res.status >= 500 && !extractServerMessage(body)) {
    return reconcilePickOutcome(io, target, card, chosenOption, rawReasoning, requestId, c);
  }

  io.writeErr(`  ${c.red("✗")} ${readServerError(body, res.status, "record the decision")}\n`);
  return 1;
}

/** Real interactive terminal wiring. */
export function processDecideIo(projectRoot: string): DecideIo {
  return {
    projectRoot,
    env: process.env,
    stdinIsTTY: !!process.stdin.isTTY,
    stdoutIsTTY: !!process.stdout.isTTY,
    write: (t) => { process.stdout.write(t); },
    writeErr: (t) => { process.stderr.write(t); },
    readLine: async (prompt) => {
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return await rl.question(prompt); } catch { return null; } finally { rl.close(); }
    },
    fetch: globalThis.fetch.bind(globalThis),
  };
}
