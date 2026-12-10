import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, isClosedArtifactStatus, PAGE_HTML_MAX_BYTES } from "@deeppairing/shared";
import { z } from "zod";
import { buildArtifactUrl } from "../companion-url.js";
import { DaemonClient } from "../daemon/client.js";
import { daemonAuthHeaders, ensureDaemon, isDaemonRunning, probeDaemonIdentity } from "../daemon/lifecycle.js";
import { STANDALONE_PAGE_MAX_BODY_BYTES } from "../http/guards.js";
import { ERROR_CODES } from "../error-codes.js";
import { MAX_DECISION_WAIT_MS } from "../mcp/tools/decision-feedback.js";
import { createStandaloneSessionId, isStandaloneSessionForProject, isStandaloneSessionId } from "../standalone-session-id.js";
import type { ToolResult } from "../mcp/tools/types.js";
import { readBoundedPageFile } from "./page-file.js";
import { inferPageTitle } from "../mcp/page-title.js";
import { validatePresentPageInput } from "../mcp/validate-tool-input.js";
import {
  abortableSleep, retryAfterResume, serveStandaloneSession, stopStandaloneDaemon, StopTransportError,
  type RunningDaemon, type ServeExitStatus, type StopReceipt, type StopRequestOutcome,
} from "./standalone-lifecycle.js";
import type { PageLintWarning } from "../mcp/page-lint.js";
import { readSessionDirectories } from "./session-selection.js";
import { pageRevisionFeedbackIdsSchema } from "../store/page-revision-feedback.js";

const SESSION_REQUEST_TIMEOUT_MS = 5_000;
const PRESENT_OPTIONS_USAGE = "Usage: deeppairing present options --session-id ID [--request-id UUID] --file options.json";
const PRESENT_PAGE_USAGE = "Usage: deeppairing present page [--session-id ID] [--request-id UUID] (--file page.html | --path page-inside-project.html) [--title T] [--summary S] [--concept C]";
const PRESENT_USAGE = `${PRESENT_OPTIONS_USAGE}\n       ${PRESENT_PAGE_USAGE.replace(/^Usage: /, "")}`;
const READ_DECISION_USAGE = "Usage: deeppairing read-decision --session-id ID --decision-id ID [--wait-ms MS]";
const READ_PAGE_FEEDBACK_USAGE = "Usage: deeppairing read-page-feedback --session-id ID --artifact-id ID [--wait-ms MS]";
const REVISE_PAGE_USAGE = "Usage: deeppairing revise-page --session-id ID --artifact-id ID --request-id UUID --file page.html --reason TEXT [--ack-comment-id ID ...]";
const STOP_USAGE = "Usage: deeppairing stop [--session-id ID]";
const SERVE_USAGE = "Usage: deeppairing serve --session-id ID";
const STOP_EXIT_WAIT_MS = 5_000;
const REPLY_COMMENT_USAGE = "Usage: deeppairing reply-comment --session-id ID --artifact-id ID --comment-id ID --request-id UUID --answer TEXT";
const PRESENT_OPTIONS_RETRY = "Reuse the request ID for unchanged input. Use a new UUID if you change the input.";
const requestIdSchema = z.string().uuid().transform((id) => id.toLowerCase());

export type PresentPageReceipt = { sessionId: string; requestId: string } & (
  | {
    artifactId: string; companionUrl: string; artifactUrl: string; sourcePath?: string; replayed?: true;
    status?: string; currentArtifactId?: string; currentVersion?: number; currentStatus?: string; note?: string;
    /** #714 gap 6 — non-blocking authoring lint from the present. */
    warnings?: PageLintWarning[]; isError?: never;
  }
  | { isError: true; code: string; reason?: string; message: string }
);

type PresentOptionsReceipt = { sessionId: string; requestId: string } & (
  | { artifactId: string; decisionId: string; companionUrl: string; artifactUrl: string; replayed?: true; isError?: never }
  | { isError: true; code: string; reason?: string; message: string }
);

export interface StandalonePresentDeps {
  connect?: (projectRoot: string, sessionId: string) => Promise<{
    client: Pick<DaemonClient, "presentStandaloneOptions" | "presentStandalonePage">
      & Partial<Pick<DaemonClient, "openStandaloneReview">>;
    companionUrl: string;
  }>;
  requireSession?: (projectRoot: string, sessionId: string) => void;
  generateRequestId?: () => string;
  generateSessionId?: (projectRoot: string) => string;
}

function resolvePresentRequestId(rawRequestId: string | undefined, generateRequestId: () => string = randomUUID): string {
  const candidate = rawRequestId === undefined ? generateRequestId() : rawRequestId;
  const parsed = requestIdSchema.safeParse(candidate);
  if (!parsed.success) throw new Error(`--request-id must be a UUID. ${PRESENT_OPTIONS_RETRY}`);
  return parsed.data;
}

function presentRetryHint(requestId: string, kind: "options" | "page", sessionId?: string): string {
  if (sessionId !== undefined) {
    return `If retrying unchanged ${kind} input, pass --session-id ${sessionId} --request-id ${requestId} to avoid creating a duplicate session or artifact.`;
  }
  return `If retrying unchanged ${kind} input, pass --request-id ${requestId} to avoid creating a duplicate.`;
}

/** HTTP success alone cannot confirm a presentation or retire its retry identity. */
function confirmedPresentEnvelope(value: unknown, requestId: string, kind: "options" | "page", sessionId?: string): ToolResult {
  const record = (input: unknown): input is Record<string, unknown> =>
    input !== null && typeof input === "object" && !Array.isArray(input);
  const unconfirmed = () => new Error(`The daemon did not confirm the ${kind} presentation. ${presentRetryHint(requestId, kind, sessionId)}`);
  if (!record(value)) throw unconfirmed();
  const { content, isError, structuredContent, _meta } = value;
  const textEntry = (item: unknown): item is ToolResult["content"][number] =>
    record(item) && item.type === "text" && typeof item.text === "string";
  if (!Array.isArray(content) || !content.every(textEntry) ||
      (isError !== undefined && typeof isError !== "boolean") ||
      (structuredContent !== undefined && !record(structuredContent)) ||
      (_meta !== undefined && !record(_meta))) throw unconfirmed();
  return { content, isError, structuredContent, _meta };
}

export function requireStandaloneSession(projectRoot: string, sessionId: string): void {
  if (!isStandaloneSessionId(sessionId)) throw new Error("Use a standalone session ID returned by deeppairing open.");
  if (!isStandaloneSessionForProject(sessionId, projectRoot) || !readSessionDirectories(projectRoot).includes(sessionId)) {
    throw new Error("No standalone session with that ID exists in this project.");
  }
}

async function connectStandaloneSession(projectRoot: string, sessionId: string) {
  const { pid, port, authToken } = await ensureDaemon(projectRoot, { standalone: true });
  if (!authToken) throw new Error("The project's daemon did not advertise an authentication token. Run deeppairing doctor.");
  const client = new DaemonClient(port, sessionId, projectRoot, authToken);
  const companionUrl = `http://localhost:${port}/?session=${encodeURIComponent(sessionId)}`;
  const daemon: RunningDaemon = { pid, port, authToken };
  return { client, companionUrl, daemon };
}

type StandaloneReceipt = { sessionId: string; companionUrl: string; endedAt?: string };

export async function standaloneSession(
  projectRoot: string,
  command: "open" | "resume",
  args: string[],
): Promise<StandaloneReceipt> {
  return (await openStandaloneReviewOn(projectRoot, command, args)).receipt;
}

/**
 * The `open`/`resume` verbs, also returning the identity of the daemon that
 * produced the receipt. Internal: `serve` pins that exact instance (Sol #811
 * P2); the public receipt never carries the token.
 */
async function openStandaloneReviewOn(
  projectRoot: string,
  command: "open" | "resume",
  args: string[],
): Promise<{ receipt: StandaloneReceipt; daemon: RunningDaemon }> {
  let sessionId: string;
  if (command === "resume") {
    if (args.length !== 1) throw new Error("Usage: deeppairing resume <standalone-session-id>");
    sessionId = args[0]!;
    requireStandaloneSession(projectRoot, sessionId);
  } else {
    if (args.length !== 0) throw new Error("Usage: deeppairing open");
    sessionId = createStandaloneSessionId(projectRoot);
  }

  const { client, companionUrl, daemon } = await connectStandaloneSession(projectRoot, sessionId);
  try {
    const { endedAt } = await client.openStandaloneReview(command, projectRoot, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
    if (endedAt) {
      const historyUrl = new URL(companionUrl);
      historyUrl.search = "";
      historyUrl.searchParams.set("history", sessionId);
      return { receipt: { sessionId, companionUrl: historyUrl.href, endedAt }, daemon };
    }
  } catch (err) {
    const recovery = command === "open" ? ` If the request reached the daemon, recover with 'deeppairing resume ${sessionId}'.` : "";
    throw new Error(`${errorMessage(err)}${recovery}`);
  }
  return { receipt: { sessionId, companionUrl }, daemon };
}

/**
 * #807 — `deeppairing stop [--session-id ID]`: end this project's daemon
 * through its cooperative shutdown route. Never spawns a daemon.
 */
export async function standaloneStop(projectRoot: string, args: string[]): Promise<StopReceipt> {
  const { values, positionals } = parseArgs({ args, options: { "session-id": { type: "string" } }, allowPositionals: true });
  if (positionals.length) throw new Error(STOP_USAGE);
  const sessionId = values["session-id"];
  if (sessionId !== undefined) requireStandaloneSession(projectRoot, sessionId);
  return stopStandaloneDaemon(sessionId, {
    findDaemon: async () => {
      const info = await isDaemonRunning(projectRoot);
      return info ? { pid: info.pid, port: info.port } : null;
    },
    requestStop: (daemon) => requestDaemonStop(projectRoot, daemon),
    waitForExit: async (daemon) => {
      const deadline = Date.now() + STOP_EXIT_WAIT_MS;
      while (Date.now() < deadline) {
        const identity = await probeDaemonIdentity(daemon.port, 500);
        if (!identity || identity.pid !== daemon.pid) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    },
  });
}

async function requestDaemonStop(projectRoot: string, daemon: RunningDaemon): Promise<StopRequestOutcome> {
  let res: Response;
  try {
    res = await fetch(`http://localhost:${daemon.port}/api/standalone/stop`, {
      method: "POST",
      redirect: "error",
      headers: { ...daemonAuthHeaders(projectRoot), "X-DeepPairing-Confirm-Pid": String(daemon.pid) },
      signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new StopTransportError(`Could not reach the daemon (pid ${daemon.pid}) to stop it: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  let body: { status?: unknown; pid?: unknown; liveSessions?: unknown; error?: unknown } = {};
  try { body = await res.json(); } catch { /* reported below */ }
  if (res.status === 404) {
    throw new Error("The running daemon predates deeppairing stop. Restart it with the current deepPairing version.");
  }
  if (!res.ok) {
    throw new Error(typeof body.error === "string" ? body.error : `The daemon refused the stop (${res.status}).`);
  }
  const pid = typeof body.pid === "number" ? body.pid : daemon.pid;
  if (body.status === "in_use") {
    return { status: "in_use", pid, liveSessions: typeof body.liveSessions === "number" ? body.liveSessions : 1 };
  }
  if (body.status === "stopping") return { status: "stopping", pid };
  throw new Error("The daemon did not confirm the stop.");
}

/**
 * #807 — `deeppairing serve --session-id ID`: hold the review's daemon open
 * in the foreground (see standalone-lifecycle.ts for why this exists).
 */
export async function standaloneServe(projectRoot: string, args: string[], signal: AbortSignal): Promise<ServeExitStatus> {
  const { values, positionals } = parseArgs({ args, options: { "session-id": { type: "string" } }, allowPositionals: true });
  const sessionId = values["session-id"];
  if (!sessionId || positionals.length) throw new Error(SERVE_USAGE);
  requireStandaloneSession(projectRoot, sessionId);
  return serveStandaloneSession({
    resume: () => openStandaloneReviewOn(projectRoot, "resume", [sessionId]),
    // Never spawn here: a daemon that is gone was stopped on purpose (or
    // died), and serve reports that instead of quietly replacing it.
    findDaemon: async () => {
      const info = await isDaemonRunning(projectRoot);
      return info ? { pid: info.pid, port: info.port, authToken: info.authToken } : null;
    },
    keepAlive: async (daemon) => {
      if (!daemon.authToken) return "alive"; // daemon.json not rewritten yet; try next tick
      try {
        const client = new DaemonClient(daemon.port, sessionId, projectRoot, daemon.authToken);
        // The resume route refreshes the idle timer and reloads the review
        // if a restarted daemon lost it. It registers no wrapper.
        const { endedAt } = await client.openStandaloneReview("resume", projectRoot, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
        return endedAt ? "ended" : "alive";
      } catch {
        return "alive"; // transient (closing, busy): the next tick decides
      }
    },
    sleep: abortableSleep,
    print: (line) => console.log(JSON.stringify(line)),
  }, signal);
}

export async function standaloneReadDecision(projectRoot: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: { "session-id": { type: "string" }, "decision-id": { type: "string" }, "wait-ms": { type: "string" } },
  });
  const { "session-id": sessionId, "decision-id": decisionId, "wait-ms": requestedWait } = values;
  if (!sessionId || !decisionId?.trim()) throw new Error(READ_DECISION_USAGE);
  let waitMs: number | undefined;
  if (requestedWait !== undefined) {
    waitMs = Number(requestedWait);
    if (!/^\d+$/.test(requestedWait) || waitMs < 1 || waitMs > MAX_DECISION_WAIT_MS) {
      throw new Error("--wait-ms must be a whole number from 1 to 30000.");
    }
  }
  requireStandaloneSession(projectRoot, sessionId);
  const { client } = await connectStandaloneSession(projectRoot, sessionId);
  return retryAfterResume(
    () => client.readStandaloneDecision(projectRoot, decisionId,
      AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS + (waitMs ?? 0)), waitMs),
    () => client.openStandaloneReview("resume", projectRoot, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS)),
  );
}

export async function standaloneReadPageFeedback(projectRoot: string, args: string[]) {
  // parseArgs treats a separate negative string value as an ambiguous option.
  // Let the wait-range validation handle both --wait-ms -1 and --wait-ms=-1.
  const normalizedArgs = [...args];
  for (let index = 0; index < normalizedArgs.length - 1; index++) {
    if (normalizedArgs[index] === "--wait-ms" && /^-\d/.test(normalizedArgs[index + 1]!)) {
      normalizedArgs.splice(index, 2, `--wait-ms=${normalizedArgs[index + 1]}`);
    }
  }
  const { values } = parseArgs({
    args: normalizedArgs,
    options: { "session-id": { type: "string" }, "artifact-id": { type: "string" }, "wait-ms": { type: "string" } },
  });
  const { "session-id": sessionId, "artifact-id": artifactId, "wait-ms": requestedWait } = values;
  if (!sessionId || !artifactId?.trim()) throw new Error(READ_PAGE_FEEDBACK_USAGE);
  let waitMs: number | undefined;
  if (requestedWait !== undefined) {
    waitMs = Number(requestedWait);
    if (!/^\d+$/.test(requestedWait) || waitMs < 1 || waitMs > 30_000) {
      throw new Error("--wait-ms must be a whole number from 1 to 30000.");
    }
  }
  requireStandaloneSession(projectRoot, sessionId);
  if (waitMs === undefined) {
    const { client } = await connectStandaloneSession(projectRoot, sessionId);
    return retryAfterResume(
      () => client.readStandalonePageFeedback(projectRoot, artifactId, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS)),
      () => client.openStandaloneReview("resume", projectRoot, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS)),
    );
  }
  const cancellation = new AbortController();
  const interruptedError = () => Object.assign(new Error("Page feedback wait interrupted."), {
    code: ERROR_CODES.standalone_page_wait_interrupted,
  });
  let rejectInterrupted!: (reason: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { rejectInterrupted = reject; });
  const onInterrupt = () => {
    cancellation.abort();
    rejectInterrupted(interruptedError());
  };
  process.once("SIGINT", onInterrupt);
  try {
    // Daemon discovery has no abort API. Stop awaiting it promptly; the losing
    // connection promise stays observed and can never submit a feedback read.
    const { client } = await Promise.race([connectStandaloneSession(projectRoot, sessionId), interrupted]);
    cancellation.signal.throwIfAborted();
    return await retryAfterResume(
      () => client.readStandalonePageFeedback(projectRoot, artifactId,
        AbortSignal.any([cancellation.signal, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS + waitMs)]), waitMs),
      () => client.openStandaloneReview("resume", projectRoot,
        AbortSignal.any([cancellation.signal, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS)])),
    );
  } catch (err) {
    if (cancellation.signal.aborted) {
      throw interruptedError();
    }
    throw err;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

export async function standaloneReplyComment(projectRoot: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "session-id": { type: "string" }, "artifact-id": { type: "string" }, "comment-id": { type: "string" },
      "request-id": { type: "string" }, answer: { type: "string" },
    },
  });
  const { "session-id": sessionId, "artifact-id": rawArtifactId, "comment-id": rawCommentId,
    "request-id": rawRequestId, answer: rawAnswer } = values;
  if (!sessionId || !rawArtifactId?.trim() || !rawCommentId?.trim() || !rawRequestId || !rawAnswer?.trim()) {
    throw new Error(REPLY_COMMENT_USAGE);
  }
  const answer = rawAnswer.trim();
  if (answer.length > 4096) throw new Error("--answer must be at most 4096 characters.");
  const requestId = requestIdSchema.safeParse(rawRequestId);
  if (!requestId.success) throw new Error(`--request-id must be a UUID. ${PRESENT_OPTIONS_RETRY}`);
  requireStandaloneSession(projectRoot, sessionId);
  const artifactId = rawArtifactId.trim();
  const commentId = rawCommentId.trim();
  const receipt = { sessionId, requestId: requestId.data };
  const { client } = await connectStandaloneSession(projectRoot, sessionId);
  let result;
  try {
    result = await client.replyStandaloneComment(projectRoot, requestId.data, artifactId, commentId, answer,
      AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
  } catch (err) {
    throw new Error(`${errorMessage(err)} If retrying, use the same --request-id and reply input.`);
  }
  const details = result.structuredContent ?? {};
  if (result.isError) {
    return {
      ...details, ...receipt, isError: true,
      code: details.code ?? result._meta?.code ?? ERROR_CODES.validation_error,
      message: result.content[0]?.text ?? "The daemon refused the comment reply.",
    };
  }
  if (details.sessionId !== sessionId || details.requestId !== requestId.data ||
    details.artifactId !== artifactId || details.commentId !== commentId ||
    typeof details.replyCommentId !== "string" || !details.replyCommentId.trim() ||
    (details.replayed !== undefined && details.replayed !== true)) {
    throw new Error("The daemon did not confirm the comment reply. If retrying, use the same --request-id and reply input.");
  }
  return { ...details, ...receipt, isError: undefined };
}

export async function standaloneRevisePage(projectRoot: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "session-id": { type: "string" }, "artifact-id": { type: "string" },
      "request-id": { type: "string" }, file: { type: "string" }, reason: { type: "string" },
      "ack-comment-id": { type: "string", multiple: true },
    },
  });
  const { "session-id": sessionId, "artifact-id": artifactId, "request-id": rawRequestId, file, reason } = values;
  if (!sessionId || !artifactId?.trim() || !rawRequestId || !file || !reason?.trim()) throw new Error(REVISE_PAGE_USAGE);
  requireStandaloneSession(projectRoot, sessionId);
  const requestId = requestIdSchema.safeParse(rawRequestId);
  if (!requestId.success) throw new Error(`--request-id must be a UUID. ${PRESENT_OPTIONS_RETRY}`);
  const requestedIds = values["ack-comment-id"];
  const acknowledgement = pageRevisionFeedbackIdsSchema.optional().safeParse(requestedIds);
  if (!acknowledgement.success) throw new Error("--ack-comment-id accepts up to 50 unique comment IDs, each 1–128 characters.");

  const receipt = { sessionId, requestId: requestId.data };
  const read = readBoundedPageFile(file, PAGE_HTML_MAX_BYTES);
  if (!read.ok) {
    return {
      ...receipt, isError: true, code: ERROR_CODES.body_too_large,
      message: `The page file is at least ${read.size} bytes, over the ${PAGE_HTML_MAX_BYTES}-byte page cap. Trim it, and use a new request ID for the changed input.`,
    };
  }
  if (!read.bytes.toString("utf8").trim()) throw new Error("The page file is empty.");
  const { client, companionUrl } = await connectStandaloneSession(projectRoot, sessionId);
  let result;
  try {
    result = await client.reviseStandalonePage(projectRoot, requestId.data, artifactId.trim(), read.bytes.toString("base64"),
      reason.trim(), AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS), acknowledgement.data);
  } catch (err) {
    if (err instanceof Error && "status" in err && err.status === 413) {
      return { ...receipt, isError: true, code: ERROR_CODES.body_too_large, message: errorMessage(err).replace(/^\[deepPairing\] /, "") };
    }
    throw new Error(`${errorMessage(err)} If retrying, use the same --request-id and revision input.`);
  }
  const details = result.structuredContent ?? {};
  if (result.isError) {
    return {
      ...receipt, ...details, isError: true,
      code: details.code ?? result._meta?.code ?? ERROR_CODES.validation_error,
      message: result.content[0]?.text ?? "The daemon refused the page revision.",
    };
  }
  if (details.sessionId !== sessionId || details.parentArtifactId !== artifactId.trim() ||
    typeof details.artifactId !== "string" || typeof details.version !== "number" ||
    (acknowledgement.data && !confirmsRevisionFeedback(details, acknowledgement.data))) {
    throw new Error("The daemon did not confirm the page revision. If retrying, use the same --request-id and revision input.");
  }
  return { ...details, ...receipt, companionUrl, isError: undefined };
}

function confirmsRevisionFeedback(details: Record<string, unknown>, requested: string[]): boolean {
  const { acknowledgedCommentIds, deferredCommentIds = [] } = details;
  if (!Array.isArray(acknowledgedCommentIds) || !Array.isArray(deferredCommentIds)) return false;
  const settled = [...acknowledgedCommentIds, ...deferredCommentIds];
  return pageRevisionFeedbackIdsSchema.safeParse(settled).success &&
    JSON.stringify(settled.sort()) === JSON.stringify([...requested].sort());
}

export async function standalonePresent(
  projectRoot: string,
  args: string[],
  deps: StandalonePresentDeps = {},
): Promise<PresentOptionsReceipt | PresentPageReceipt> {
  if (args[0] === "page") return standalonePresentPage(projectRoot, args.slice(1), deps);
  if (args[0] !== "options") throw new Error(PRESENT_USAGE);
  const { values } = parseArgs({
    args: args.slice(1),
    options: { "session-id": { type: "string" }, "request-id": { type: "string" }, file: { type: "string" } },
  });
  const { "session-id": sessionId, "request-id": rawRequestId, file } = values;
  if (!sessionId || !file) throw new Error(PRESENT_OPTIONS_USAGE);
  (deps.requireSession ?? requireStandaloneSession)(projectRoot, sessionId);
  const requestId = resolvePresentRequestId(rawRequestId, deps.generateRequestId);

  const json = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    throw new Error("The options file must contain valid JSON.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("The options file must contain a JSON object.");

  const { client, companionUrl } = await (deps.connect ?? connectStandaloneSession)(projectRoot, sessionId);
  let result;
  try {
    result = await client.presentStandaloneOptions(projectRoot, requestId, input as Record<string, unknown>, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
  } catch (err) {
    throw new Error(`${errorMessage(err)} ${presentRetryHint(requestId, "options")}`);
  }
  const receipt = { sessionId, requestId };
  result = confirmedPresentEnvelope(result, requestId, "options");
  if (result.isError) {
    const { code: structuredCode, reason } = result.structuredContent ?? {};
    const metaCode = result._meta?.code;
    const code = typeof structuredCode === "string" ? structuredCode : typeof metaCode === "string" ? metaCode : "present_options_refused";
    const message = result.content[0]?.text ?? "The daemon refused the options proposal.";
    return {
      ...receipt,
      isError: true,
      code,
      ...(typeof reason === "string" ? { reason } : {}),
      message: code === ERROR_CODES.standalone_operation_conflict ? message : `${message} ${PRESENT_OPTIONS_RETRY}`,
    };
  }
  const { artifactId, decisionId, replayed } = result.structuredContent ?? {};
  if (typeof artifactId !== "string" || typeof decisionId !== "string") {
    throw new Error(`The daemon did not confirm the options presentation. ${presentRetryHint(requestId, "options")}`);
  }
  return {
    ...receipt,
    artifactId,
    decisionId,
    companionUrl,
    artifactUrl: buildArtifactUrl(companionUrl, artifactId),
    ...(replayed === true ? { replayed: true as const } : {}),
  };
}

/**
 * Resolve `--path` against the CLI's cwd and express it relative to the
 * project root (the daemon accepts only project-relative paths and re-checks
 * containment itself). Refuses a path that lands outside the root.
 */
function projectRelativePath(projectRoot: string, requested: string): string {
  if (!requested) throw new Error(PRESENT_PAGE_USAGE);
  const target = path.resolve(process.cwd(), requested);
  const inside = (root: string) => {
    const rel = path.relative(root, target);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : undefined;
  };
  let rel = inside(projectRoot);
  if (rel === undefined) {
    try { rel = inside(realpathSync(projectRoot)); } catch { /* keep the lexical answer */ }
  }
  if (rel === undefined) {
    throw new Error(`--path ${requested} is outside the project root (${projectRoot}). Use --file to present a page from elsewhere.`);
  }
  return rel.split(path.sep).join("/");
}

/**
 * #679/#680 — present an HTML page without MCP. `--file` sends the page inline
 * (any readable file; not watched). `--path` names a file inside the project:
 * the daemon reads it through presentPage's own contained reader, and the page
 * is file-backed, so later saves record new versions while it is under review.
 */
async function standalonePresentPage(
  projectRoot: string,
  args: string[],
  deps: StandalonePresentDeps = {},
): Promise<PresentPageReceipt> {
  const { values } = parseArgs({
    args,
    options: {
      "session-id": { type: "string" }, "request-id": { type: "string" },
      file: { type: "string" }, path: { type: "string" },
      title: { type: "string" }, summary: { type: "string" }, concept: { type: "string" },
    },
  });
  const { "session-id": rawSessionId, "request-id": rawRequestId, file, path: pagePath, title, summary, concept } = values;
  if ((file === undefined) === (pagePath === undefined)) {
    throw new Error(PRESENT_PAGE_USAGE);
  }
  const autoOpen = rawSessionId === undefined;
  if (autoOpen) {
    if (pagePath !== undefined) {
      throw new Error(`--session-id is required with --path. ${PRESENT_PAGE_USAGE}`);
    }
    if (rawRequestId !== undefined) {
      throw new Error("--session-id is required when --request-id is supplied. Pass the sessionId from the original receipt or error to retry safely.");
    }
  } else {
    if (!rawSessionId) throw new Error(PRESENT_PAGE_USAGE);
    (deps.requireSession ?? requireStandaloneSession)(projectRoot, rawSessionId);
  }
  if (title !== undefined && !title.trim()) {
    throw new Error("--title must not be empty.");
  }
  const requestId = resolvePresentRequestId(rawRequestId, deps.generateRequestId);

  const optionalMeta = { ...(summary !== undefined ? { summary } : {}), ...(concept !== undefined ? { concept } : {}) };
  let resolvedTitle = title;
  let page: { htmlBase64: string } | { path: string };
  if (file !== undefined) {
    const read = readBoundedPageFile(file, PAGE_HTML_MAX_BYTES);
    if (!read.ok) {
      const capMsg = `The page file is at least ${read.size} bytes, over the ${PAGE_HTML_MAX_BYTES}-byte page cap.`;
      if (autoOpen) {
        throw new Error(`${capMsg} Trim it before presenting.`);
      }
      return {
        sessionId: rawSessionId!, requestId, isError: true, code: ERROR_CODES.body_too_large,
        message: `${capMsg} Trim it, and use a new request ID for the changed input.`,
      };
    }
    const htmlText = read.bytes.toString("utf8");
    if (!htmlText.trim()) throw new Error("The page file is empty.");
    if (resolvedTitle === undefined) {
      resolvedTitle = inferPageTitle(htmlText, file);
      if (!resolvedTitle) throw new Error("Could not infer a page title; pass --title.");
    }
    if (autoOpen) {
      const validated = validatePresentPageInput({
        title: resolvedTitle,
        html: htmlText,
        ...optionalMeta,
      });
      if (!validated.ok) {
        throw new Error(validated.error.content[0]?.text ?? "Invalid page input.");
      }
    }
    page = { htmlBase64: read.bytes.toString("base64") };
  } else {
    // Keep inferred --title out of the --path payload so the daemon's
    // receipt lookup replays without reading disk and before readPageSource.
    page = { path: projectRelativePath(projectRoot, pagePath ?? "") };
  }

  const sessionId = autoOpen ? (deps.generateSessionId ?? createStandaloneSessionId)(projectRoot) : rawSessionId!;
  const retrySessionId = autoOpen ? sessionId : undefined;
  const meta = { ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}), ...optionalMeta };
  const pageArgsPayload = { ...meta, ...page };
  if (autoOpen) {
    const wireBytes = Buffer.byteLength(
      JSON.stringify({ expectedProjectRoot: projectRoot, operationId: requestId, args: pageArgsPayload }),
      "utf8",
    );
    if (wireBytes > STANDALONE_PAGE_MAX_BODY_BYTES) {
      throw new Error(
        `Request body exceeds the ${STANDALONE_PAGE_MAX_BODY_BYTES}-byte standalone page cap ` +
        `(a ${PAGE_HTML_MAX_BYTES}-byte page plus its metadata). Trim the page or metadata before presenting.`,
      );
    }
  }
  const { client, companionUrl } = await (deps.connect ?? connectStandaloneSession)(projectRoot, sessionId);
  if (autoOpen) {
    if (typeof client.openStandaloneReview !== "function") {
      throw new Error(`Could not open a standalone session for ${sessionId}.`);
    }
    try {
      const opened = await client.openStandaloneReview("open", projectRoot, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
      if (opened.endedAt) {
        throw new Error(`Opened standalone session ${sessionId} is already ended.`);
      }
    } catch (err) {
      throw new Error(`${errorMessage(err)} If the request reached the daemon, recover with 'deeppairing resume ${sessionId}'.`);
    }
  }

  const receipt = { sessionId, requestId };
  let result;
  try {
    result = await client.presentStandalonePage(projectRoot, requestId, pageArgsPayload, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
  } catch (err) {
    if (err instanceof Error && "status" in err && err.status === 413) {
      return { ...receipt, isError: true, code: ERROR_CODES.body_too_large, message: errorMessage(err).replace(/^\[deepPairing\] /, "") };
    }
    throw new Error(`${errorMessage(err)} ${presentRetryHint(requestId, "page", retrySessionId)}`);
  }
  return pageReceiptFromResult(receipt, companionUrl, result, retrySessionId);
}

/**
 * Map the daemon's present-page tool result to the CLI's JSON receipt
 * (exported for tests: the CLI layer has no process-level unit harness).
 */
export function pageReceiptFromResult(
  receipt: { sessionId: string; requestId: string },
  companionUrl: string,
  rawResult: unknown,
  retrySessionId?: string,
): PresentPageReceipt {
  const result = confirmedPresentEnvelope(rawResult, receipt.requestId, "page", retrySessionId);
  if (result.isError) {
    const { code: structuredCode, reason } = result.structuredContent ?? {};
    const metaCode = result._meta?.code;
    const code = typeof structuredCode === "string" ? structuredCode : typeof metaCode === "string" ? metaCode : "present_page_refused";
    const message = result.content[0]?.text ?? "The daemon refused the page.";
    return {
      ...receipt,
      isError: true,
      code,
      ...(typeof reason === "string" ? { reason } : {}),
      message: code === ERROR_CODES.standalone_operation_conflict ? message : `${message} ${PRESENT_OPTIONS_RETRY}`,
    };
  }
  const { artifactId, sourcePath, replayed, status, currentArtifactId, currentVersion, currentStatus, warnings } = result.structuredContent ?? {};
  if (typeof artifactId !== "string") {
    throw new Error(`The daemon did not confirm the page presentation. ${presentRetryHint(receipt.requestId, "page", retrySessionId)}`);
  }
  const moved = typeof currentArtifactId === "string" && typeof currentVersion === "number";
  return {
    ...receipt, artifactId, companionUrl, artifactUrl: buildArtifactUrl(companionUrl, artifactId),
    ...(typeof sourcePath === "string" ? { sourcePath } : {}),
    ...(replayed === true ? { replayed: true as const } : {}),
    ...(Array.isArray(warnings) && warnings.length > 0 ? { warnings: warnings as PageLintWarning[] } : {}),
    ...(typeof status === "string" ? { status } : {}),
    ...(moved ? { currentArtifactId, currentVersion, ...(typeof currentStatus === "string" ? { currentStatus } : {}) } : {}),
    ...(replayed === true && moved && currentArtifactId !== artifactId
      ? { note: `replayed; the page has since moved to v${currentVersion} (${currentArtifactId})` }
      : replayed === true && typeof status === "string" && isClosedArtifactStatus(status)
        ? { note: `replayed; the page is ${status}` }
        : {}),
  };
}
