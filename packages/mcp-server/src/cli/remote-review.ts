import { readDaemonInfo } from "../daemon/lifecycle.js";
import { GRANT_LIFETIME_MS, INVITATION_LIFETIME_MS, INVITATION_TOKEN } from "../daemon/remote-review/grants.js";
import { isLocalPort, readOperatorCapability } from "../daemon/remote-review/operator-capability.js";
import { parseRemoteReviewOrigin } from "../daemon/remote-review/origin.js";
import { projectHashOf } from "../project-root.js";
import { isStandaloneSessionForProject } from "../standalone-session-id.js";
import { safeText, type StanceIo } from "./stance-allow.js";

type RemoteIo = Pick<StanceIo, "projectRoot" | "env" | "stdinIsTTY" | "stdoutIsTTY" | "write" | "writeErr" | "readLine" | "fetch">;
const confirmation = "invite";

function terminalValue(value: string): string {
  return JSON.stringify(safeText(value));
}

export async function runRemoteReviewCommand(args: string[], io: RemoteIo): Promise<number> {
  const fail = (message: string) => { io.writeErr(message + "\n"); return 1; };
  const [command, sessionId] = args;
  if ((command !== "invite" && command !== "revoke") || args.length !== 2 || !sessionId ||
      !isStandaloneSessionForProject(sessionId, io.projectRoot)) {
    return fail("Usage: deeppairing remote invite|revoke <standalone-session-id>");
  }

  function request(port: number, secret: string, route: string, body: object) {
    return io.fetch(`http://127.0.0.1:${port}/api/remote-review/${route}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "X-Project-Hash": projectHashOf(io.projectRoot),
        "Content-Type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify(body),
    }).catch(() => null);
  }

  if (command === "revoke") {
    const target = readDaemonInfo(io.projectRoot);
    if (!isLocalPort(target?.port) || !target.authToken) return fail("This project's daemon is unavailable.");
    const result = await request(target.port, target.authToken, "revoke", { sessionId });
    if (result?.status !== 204) return fail("Revocation could not be confirmed. Retry against this project's running daemon.");
    io.write("Remote invitations and browser access for this session have been revoked.\n");
    return 0;
  }

  if (io.env.CI || io.env.CLAUDECODE || !io.stdinIsTTY || !io.stdoutIsTTY) {
    return fail("Run remote invite yourself in an interactive terminal outside Claude Code and CI.");
  }
  const instanceId = readDaemonInfo(io.projectRoot)?.instanceId;
  const target = instanceId && readOperatorCapability(io.projectRoot, instanceId);
  if (!target) return fail("This project's terminal invitation authority is unavailable.");
  const previewReply = await request(target.port, target.secret, "invite/preview", { sessionId });
  if (!previewReply?.ok) return fail("This session is unavailable for remote invitation.");
  const preview = await previewReply.json().catch(() => null) as {
    ticket?: unknown; origin?: unknown; lifetimeMs?: unknown; sessionTitle?: unknown;
  } | null;

  let origin: string | undefined;
  try {
    if (typeof preview?.origin === "string") origin = parseRemoteReviewOrigin(preview.origin)?.origin;
  } catch {
    return fail("The daemon did not return a valid review origin.");
  }
  if (!origin || origin !== preview?.origin || preview.lifetimeMs !== INVITATION_LIFETIME_MS ||
      typeof preview.ticket !== "string" || !/^[a-f0-9]{32}$/.test(preview.ticket)) {
    return fail("The daemon did not return a valid invitation preview.");
  }

  io.write([
    "Invite a reader to this standalone review",
    `Project: ${terminalValue(io.projectRoot)}`,
    ...(typeof preview.sessionTitle === "string" && preview.sessionTitle.trim()
      ? [`Session title: ${terminalValue(preview.sessionTitle.slice(0, 256))}`] : []),
    `Session ID: ${sessionId}`,
    `Origin: ${origin}`,
    `The single-use link can be redeemed for ${INVITATION_LIFETIME_MS / 60_000} minutes.`,
    `The reader gets up to ${GRANT_LIFETIME_MS / 3_600_000} hours of read-only access after redeeming it.`,
    "",
  ].join("\n"));
  if (await io.readLine(`Type ${confirmation} to create the link: `) !== confirmation) return fail("Invitation canceled.");

  const result = await request(target.port, target.secret, "invite", { sessionId, ticket: preview.ticket });
  if (!result || result.status >= 500) {
    return fail("Invitation creation could not be confirmed. Revoke remote access before retrying.");
  }
  if (!result.ok) return fail("The invitation was refused. Check the session and request a new preview.");
  const receipt = await result.json().catch(() => null) as { invitation?: unknown } | null;
  if (typeof receipt?.invitation !== "string" || receipt.invitation.length !== 97 || !INVITATION_TOKEN.test(receipt.invitation)) {
    return fail("The invitation receipt was unreadable. Revoke remote access before retrying.");
  }

  io.write(`${origin}/remote/#invite=${receipt.invitation}\n`);
  return 0;
}
