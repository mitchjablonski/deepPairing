/**
 * #620 — `deeppairing decide [decisionId]` for human interactive terminal use.
 *
 * Reads live sessions and open option cards from the running daemon via the
 * same bearer + project-hash-gated HTTP API the companion UI uses, and commits
 * either an option pick (`POST /api/decisions/:decisionId`) or a whole-card
 * rejection (`POST /api/artifacts/:artifactId/status`). Never writes store
 * files directly and never spawns a daemon.
 */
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

type CandidateLookup =
  | { open: OpenDecisionCard[]; closedMatch?: undefined }
  | { open: OpenDecisionCard[]; closedMatch: ClosedDecisionMatch };

function color(env: NodeJS.ProcessEnv) {
  const on = !env.NO_COLOR;
  const wrap = (code: string) => (s: string) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { red: wrap("31"), green: wrap("32"), bold: wrap("1"), dim: wrap("2"), cyan: wrap("36"), yellow: wrap("33") };
}

/** Human-only interactive guard; mirrors `stance allow` / `stance retire`. */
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

function daemonTarget(io: Pick<DecideIo, "projectRoot">): { base: string; headers: Record<string, string> } | null {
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

function extractCardContent(artifact: Artifact, record: DecisionRecord | undefined): {
  decisionId: string;
  title: string;
  context: string;
  stakes?: "low" | "medium" | "high";
  options: DecisionOption[];
} | null {
  const parsedContent = DecisionContentSchema.safeParse(artifact.content);
  const content: Partial<DecisionContent> = parsedContent.success
    ? parsedContent.data
    : ((artifact.content ?? {}) as Partial<DecisionContent>);
  const decisionId = record?.decisionId ?? content.decisionId ?? artifact.id;
  const options = record?.options ?? (Array.isArray(content.options) ? content.options : []);
  if (!decisionId || options.length === 0) return null;
  const title = record?.title?.trim() || content.title?.trim() || artifact.title || decisionId;
  const context = record?.context ?? content.context ?? "";
  const stakes = record?.stakes ?? content.stakes;
  return { decisionId, title, context, stakes, options };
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

async function discoverDecisions(
  io: DecideIo,
  target: { base: string; headers: Record<string, string> },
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
  const sessionsPayload = await sessionsRes.json().catch(() => null) as { sessions?: unknown } | null;
  const sessions = Array.isArray(sessionsPayload?.sessions)
    ? sessionsPayload.sessions.filter((s): s is ActiveSessionEntry =>
      !!s && typeof s === "object" && typeof (s as { sessionId?: unknown }).sessionId === "string")
    : [];

  const open: OpenDecisionCard[] = [];
  let closedMatch: ClosedDecisionMatch | undefined;

  for (const session of sessions) {
    const stateRes = await io.fetch(`${target.base}/api/state`, {
      headers: { ...target.headers, "X-Session-Id": session.sessionId },
      redirect: "error",
    }).catch(() => null);
    if (!stateRes?.ok) continue;
    const state = await stateRes.json().catch(() => null) as DaemonStatePayload | null;
    if (!state || !Array.isArray(state.artifacts)) continue;
    const rawDecisions = Array.isArray(state.decisions) ? state.decisions : [];
    const { byDecisionId, byArtifactId } = indexDecisionsByArtifactAndId(rawDecisions);

    for (const rawArt of state.artifacts) {
      const artifact = normalizeArtifact(rawArt);
      if (!artifact || artifact.type !== "decision") continue;
      const contentDecisionId = typeof (artifact.content as { decisionId?: unknown })?.decisionId === "string"
        ? (artifact.content as { decisionId: string }).decisionId
        : undefined;
      const record = (contentDecisionId ? byDecisionId.get(contentDecisionId) : undefined)
        ?? byArtifactId.get(artifact.id)
        ?? byDecisionId.get(artifact.id);
      const card = extractCardContent(artifact, record);
      if (!card) continue;

      const isTarget = requestedId !== undefined &&
        (card.decisionId === requestedId || artifact.id === requestedId);
      const alreadyAnswered = !!record?.response?.optionId;
      const answerable = !isClosedArtifactStatus(artifact.status) && decisionCanAcceptAnswer(artifact.status);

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

  return { ok: true, lookup: closedMatch ? { open, closedMatch } : { open } };
}

function formatSessionTag(card: Pick<OpenDecisionCard, "sessionId" | "sessionLabel" | "sessionTitle">): string {
  const label = card.sessionLabel?.trim() || card.sessionTitle?.trim();
  return label ? `${safeText(label)} (${safeText(card.sessionId)})` : safeText(card.sessionId);
}

function renderCard(card: OpenDecisionCard, projectRoot: string, c: ReturnType<typeof color>): string {
  const lines: string[] = [];
  const stakesBadge = card.stakes === "high" ? ` ${c.yellow("[HIGH STAKES]")}` : card.stakes === "medium" ? ` ${c.cyan("[MEDIUM STAKES]")}` : "";
  lines.push("");
  lines.push(`${c.bold(safeText(card.title))}${stakesBadge}`);
  lines.push(c.dim(`  Project: ${safeText(path.basename(projectRoot))}  •  Session: ${formatSessionTag(card)}  •  ID: ${safeText(card.decisionId)}`));
  if (card.context.trim() && card.context.trim() !== card.title.trim()) {
    lines.push("");
    for (const line of safeText(card.context.trim()).split("\n")) {
      lines.push(`  ${line}`);
    }
  }
  lines.push("");
  card.options.forEach((opt, idx) => {
    const rec = opt.recommendation ? ` ${c.green("(recommended)")}` : "";
    lines.push(`  ${c.bold(`[${idx + 1}] ${safeText(opt.title)}`)}${rec}`);
    if (opt.description?.trim()) lines.push(`      ${safeText(opt.description.trim())}`);
    if (opt.concept?.name?.trim()) lines.push(c.dim(`      Concept: ${safeText(opt.concept.name.trim())}`));
    if (opt.pros?.length) lines.push(c.green(`      Pros: ${opt.pros.map((p) => safeText(p)).join("; ")}`));
    if (opt.cons?.length) lines.push(c.red(`      Cons: ${opt.cons.map((con) => safeText(con)).join("; ")}`));
  });
  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function selectCard(
  cards: OpenDecisionCard[],
  requestedId: string | undefined,
  closedMatch: ClosedDecisionMatch | undefined,
  io: DecideIo,
  c: ReturnType<typeof color>,
): Promise<{ card?: OpenDecisionCard; code: number }> {
  if (requestedId !== undefined) {
    const match = cards.find((card) => card.decisionId === requestedId || card.artifact.id === requestedId);
    if (match) return { card: match, code: 0 };
    if (closedMatch) {
      if (closedMatch.selectedOptionTitle) {
        io.writeErr(`  ${c.red("✗")} Decision "${safeText(closedMatch.decisionId)}" was already resolved (${safeText(closedMatch.selectedOptionTitle)}).\n`);
      } else {
        const statusDesc = decisionCanAcceptAnswer(closedMatch.status)
          ? closedMatch.status
          : nonAnswerableVerb(closedMatch.status as Parameters<typeof nonAnswerableVerb>[0]);
        io.writeErr(`  ${c.red("✗")} Decision "${safeText(closedMatch.decisionId)}" is already ${safeText(statusDesc)} and can no longer be answered.\n`);
      }
      return { code: 1 };
    }
    io.writeErr(`  ${c.red("✗")} No open decision card matching "${safeText(requestedId)}" was found in active sessions.\n`);
    return { code: 1 };
  }

  if (cards.length === 0) {
    io.write("  No open decision cards found for this project.\n");
    return { code: 0 };
  }
  if (cards.length === 1) return { card: cards[0], code: 0 };

  io.write(`\n  Open decision cards (${cards.length}):\n`);
  cards.forEach((card, idx) => {
    const stakes = card.stakes === "high" ? ` ${c.yellow("[high]")}` : "";
    io.write(`  [${idx + 1}] ${safeText(card.title)}${stakes}  (${safeText(card.decisionId)} • ${formatSessionTag(card)})\n`);
  });
  const choice = (await io.readLine(`  Select card (1–${cards.length}, or q to cancel): `))?.trim() ?? "";
  if (!choice || choice.toLowerCase() === "q") {
    io.writeErr("  Cancelled. Nothing was changed.\n");
    return { code: 1 };
  }
  const index = /^\d+$/.test(choice) ? Number.parseInt(choice, 10) : 0;
  if (index < 1 || index > cards.length) {
    io.writeErr(`  ${c.red("✗")} Invalid selection "${safeText(choice)}". Nothing was changed.\n`);
    return { code: 1 };
  }
  return { card: cards[index - 1], code: 0 };
}

function readServerError(body: unknown, status: number, fallbackVerb: string): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) return safeText(rec.message);
    if (typeof rec.error === "string" && rec.error.trim()) return safeText(rec.error);
  }
  return `The daemon refused to ${fallbackVerb} (${status}).`;
}

/**
 * Interactive terminal decision picker (`deeppairing decide [decisionId]`).
 * Returns the process exit code and never throws on expected refusals.
 */
export async function runDecideCommand(args: readonly string[], io: DecideIo): Promise<number> {
  const c = color(io.env);
  if (args.includes("--help") || args.includes("-h")) {
    io.writeErr(
      "  Usage: deeppairing decide [decisionId]\n" +
      "  Interactive only: inspect open option cards on the running daemon and pick an option or reject a card.\n",
    );
    return 0;
  }

  const refusal = decideSafetyRefusal(args, io);
  if (refusal) {
    io.writeErr(`  ${c.red("✗")} Nothing was decided. ${refusal}\n`);
    return 1;
  }

  if (args.length > 1 || (args.length === 1 && !args[0]?.trim())) {
    io.writeErr("  Usage: deeppairing decide [decisionId]\n");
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

  const selected = await selectCard(discovery.lookup.open, requestedId, discovery.lookup.closedMatch, io, c);
  if (!selected.card) return selected.code;
  const card = selected.card;

  io.write(renderCard(card, io.projectRoot, c));
  const action = (await io.readLine(`  Pick option (1–${card.options.length}), r to reject card, or q to cancel: `))?.trim() ?? "";
  if (!action || action.toLowerCase() === "q") {
    io.writeErr("  Cancelled. Nothing was changed.\n");
    return 1;
  }

  const sessionHeaders = { ...target.headers, "X-Session-Id": card.sessionId };

  if (action.toLowerCase() === "r") {
    const rawFeedback = (await io.readLine(`  Reason for rejecting this card (${MIN_FEEDBACK}–${MAX_FEEDBACK} characters): `))?.trim() ?? "";
    if (rawFeedback.length < MIN_FEEDBACK || rawFeedback.length > MAX_FEEDBACK) {
      io.writeErr(`  ${c.red("✗")} A rejection reason of ${MIN_FEEDBACK}–${MAX_FEEDBACK} characters is required. Nothing was rejected.\n`);
      return 1;
    }
    const rawConcept = (await io.readLine("  Optional concept label to remember (Enter to skip): "))?.trim() ?? "";
    if (rawConcept.length > MAX_CONCEPT) {
      io.writeErr(`  ${c.red("✗")} Concept label must be at most ${MAX_CONCEPT} characters. Nothing was rejected.\n`);
      return 1;
    }
    io.write(`\n  Reject card: "${safeText(card.title)}" (${safeText(card.decisionId)})\n  Reason:      "${safeText(rawFeedback)}"\n`);
    if (rawConcept) io.write(`  Concept:     "${safeText(rawConcept)}"\n`);
    const confirm = (await io.readLine(`  Type ${c.bold("reject")} to confirm: `))?.trim();
    if (confirm !== "reject") {
      io.writeErr("  Not confirmed. Nothing was rejected.\n");
      return 1;
    }

    const res = await io.fetch(`${target.base}/api/artifacts/${encodeURIComponent(card.artifact.id)}/status`, {
      method: "POST",
      headers: sessionHeaders,
      redirect: "error",
      body: JSON.stringify({
        status: "rejected",
        feedback: rawFeedback,
        ...(rawConcept ? { concept: rawConcept } : {}),
      }),
    }).catch(() => null);
    if (!res) {
      io.writeErr(`  ${c.red("✗")} Couldn't reach the deepPairing daemon while recording the rejection.\n`);
      return 1;
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      io.writeErr(`  ${c.red("✗")} ${readServerError(body, res.status, "reject this card")}\n`);
      return 1;
    }
    io.write(`  ${c.green("✓")} Rejected decision card "${safeText(card.title)}" (${safeText(card.decisionId)}).\n`);
    return 0;
  }

  const optIndex = /^\d+$/.test(action) ? Number.parseInt(action, 10) : 0;
  if (optIndex < 1 || optIndex > card.options.length) {
    io.writeErr(`  ${c.red("✗")} Invalid choice "${safeText(action)}". Nothing was decided.\n`);
    return 1;
  }
  const chosenOption = card.options[optIndex - 1]!;

  const rawReasoning = (await io.readLine("  Optional reasoning note (Enter to skip): "))?.trim() ?? "";
  if (rawReasoning.length > MAX_REASONING) {
    io.writeErr(`  ${c.red("✗")} Reasoning note must be at most ${MAX_REASONING} characters. Nothing was decided.\n`);
    return 1;
  }

  io.write(`\n  Selected: [${optIndex}] ${safeText(chosenOption.title)} (${safeText(chosenOption.id)})\n`);
  if (rawReasoning) io.write(`  Reasoning: "${safeText(rawReasoning)}"\n`);
  const confirm = (await io.readLine(`  Type ${c.bold("decide")} to confirm: `))?.trim();
  if (confirm !== "decide") {
    io.writeErr("  Not confirmed. Nothing was decided.\n");
    return 1;
  }

  const res = await io.fetch(`${target.base}/api/decisions/${encodeURIComponent(card.decisionId)}`, {
    method: "POST",
    headers: sessionHeaders,
    redirect: "error",
    body: JSON.stringify({
      optionId: chosenOption.id,
      ...(rawReasoning ? { reasoning: rawReasoning } : {}),
    }),
  }).catch(() => null);
  if (!res) {
    io.writeErr(`  ${c.red("✗")} Couldn't reach the deepPairing daemon while recording the decision.\n`);
    return 1;
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    io.writeErr(`  ${c.red("✗")} ${readServerError(body, res.status, "record the decision")}\n`);
    return 1;
  }

  io.write(`  ${c.green("✓")} Decided "${safeText(card.title)}" (${safeText(card.decisionId)}) → ${safeText(chosenOption.title)}.\n`);
  return 0;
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
