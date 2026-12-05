/**
 * #807 — `/api/standalone/stop`, the daemon side of `deeppairing stop`, against
 * the real daemon composition over a real socket (the same harness as the
 * cooperative-evict test). Exit and port release go through recorder fakes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { serve } from "@hono/node-server";
import fs from "node:fs";
import path from "node:path";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { daemonAuthHeaders } from "../lifecycle.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { ERROR_CODES } from "../../error-codes.js";

const AUTH_TOKEN = "standalone-stop-token";

let port = 0;
let tmpDir: string;
let fx: GlobalStoreFixture;
let daemon: Daemon;
let exits: number[];
let releases: Array<{ closeWs?: boolean } | undefined>;
let server: { close?: (cb?: () => void) => void } | null = null;

beforeEach(async () => {
  fx = withGlobalStore("dp-standalone-stop-");
  tmpDir = fx.dir;
  exits = [];
  releases = [];
  daemon = createDaemon({
    projectRoot: tmpDir,
    authToken: AUTH_TOKEN,
    log: () => {},
    exitProcess: (code) => exits.push(code),
    releaseListenSocket: (opts) => releases.push(opts),
    env: {},
  });
  port = await new Promise<number>((resolve) => {
    server = serve({ fetch: daemon.app.fetch, port: 0 }, (info) => resolve(info.port));
  });
  daemon.writeDaemonInfo(port);
});

afterEach(async () => {
  for (const store of daemon.sessions.values()) store.dispose();
  daemon.dispose();
  if (server) {
    await new Promise<void>((resolve) => {
      try { server!.close?.(() => resolve()); } catch { resolve(); }
    });
    server = null;
  }
  fx.dispose();
});

function stop(headers: Record<string, string> = { ...daemonAuthHeaders(tmpDir), "X-DeepPairing-Confirm-Pid": String(process.pid) }) {
  return fetch(`http://localhost:${port}/api/standalone/stop`, { method: "POST", headers });
}

describe("#807 — standalone stop route", () => {
  it("runs the cooperative shutdown: flush, port release, exit through the seam", async () => {
    const store = daemon.createSession("s_stop");
    store.createArtifact({ id: "a_stop", type: "research", title: "Pending work", content: { summary: "s" } });

    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "stopping", pid: process.pid });
    expect(releases).toEqual([{ closeWs: false }]);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "sessions", "s_stop", "artifacts.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "daemon.json"))).toBe(false);
    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 2000 });
  });

  it("leaves the daemon running while a Claude Code (MCP) wrapper is registered", async () => {
    daemon.activeSessions.add("mcp-session");
    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "in_use", pid: process.pid, liveSessions: 1 });
    expect(releases).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(exits).toEqual([]);
  });

  it("refuses a mismatched confirm-pid before doing anything", async () => {
    const res = await stop({ ...daemonAuthHeaders(tmpDir), "X-DeepPairing-Confirm-Pid": "1" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe(ERROR_CODES.evict_pid_mismatch);
    expect(releases).toEqual([]);
    expect(exits).toEqual([]);
  });

  it("is behind the project-hash gate like /api/evict", async () => {
    const res = await stop({ "X-DeepPairing-Confirm-Pid": String(process.pid) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe(ERROR_CODES.project_hash_mismatch);
    expect(exits).toEqual([]);
  });
});
