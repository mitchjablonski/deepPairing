import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export function readRemoteReviewPort(
  value: string | undefined,
  localPortBase: number,
  localPortSpan: number,
): number {
  const port = Number(value);
  if (!value || !/^[1-9]\d{3,4}$/.test(value) || port < 1024 || port > 65535 ||
      (port >= localPortBase && port < localPortBase + localPortSpan)) {
    throw new Error("DEEPPAIRING_REMOTE_PORT must be a port from 1024 to 65535 outside the local daemon's discovery range.");
  }
  return port;
}

/** Pass only the remote HTTP app. This socket never receives the local upgrade handler. */
export function startRemoteReviewListener(app: Hono, port: number) {
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port });
  const ready = new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
  return { server, ready };
}
