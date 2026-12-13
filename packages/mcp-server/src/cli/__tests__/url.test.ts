/**
 * #871 — `deeppairing url [--open]`: reuses resolveDaemonStatus with real
 * temp directories and a fake fetch implementation (fakes not mocks; never
 * spawns a real browser).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runUrlCommand } from "../url.js";
import { preferredPortFor } from "../../project-root.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-url-cmd-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeDaemonJson(root: string, info: Record<string, unknown>): void {
  const dir = path.join(root, ".deeppairing");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "daemon.json"), JSON.stringify(info));
}

function fakeFetch(alivePort: number, body: Record<string, unknown>): typeof fetch {
  return (async (url: string | URL) => {
    if (String(url) === `http://localhost:${alivePort}/api/daemon-info`) {
      return { ok: true, json: async () => body } as Response;
    }
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
}

const deadFetch = (async () => {
  throw new Error("ECONNREFUSED");
}) as unknown as typeof fetch;

describe("runUrlCommand (#871)", () => {
  it("walks up from a subdirectory, prints the live companion URL without stderr notes, and leaves openUrl uncalled without --open", async () => {
    const realRoot = fs.realpathSync(tmp);
    writeDaemonJson(realRoot, { pid: 101, port: 3912, projectRoot: realRoot });
    const subdir = path.join(realRoot, "packages", "sub");
    fs.mkdirSync(subdir, { recursive: true });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    const status = await runUrlCommand({
      startDir: subdir,
      env: {},
      fetchImpl: fakeFetch(3912, { pid: 101, version: "0.1.85", projectRoot: realRoot }),
      open: false,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
    });

    expect(status.alive).toBe(true);
    expect(stdout).toEqual(["http://localhost:3912"]);
    expect(stderr).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("opens the live URL when open=true", async () => {
    const realRoot = fs.realpathSync(tmp);
    writeDaemonJson(realRoot, { pid: 102, port: 3915, projectRoot: realRoot });

    const stdout: string[] = [];
    const opened: string[] = [];

    await runUrlCommand({
      startDir: realRoot,
      env: {},
      fetchImpl: fakeFetch(3915, { pid: 102, version: "0.1.85", projectRoot: realRoot }),
      open: true,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: () => {},
    });

    expect(stdout).toEqual(["http://localhost:3915"]);
    expect(opened).toEqual(["http://localhost:3915"]);
  });

  it("prints the deterministic preferred URL and writes the preferred-port note when no daemon is running without --open", async () => {
    const realRoot = fs.realpathSync(tmp);
    const expectedUrl = `http://localhost:${preferredPortFor(realRoot)}`;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    const status = await runUrlCommand({
      startDir: realRoot,
      env: {},
      fetchImpl: deadFetch,
      open: false,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
    });

    expect(status.alive).toBe(false);
    expect(stdout).toEqual([expectedUrl]);
    expect(stderr).toEqual(["  (preferred port — daemon not running yet; next startup binds it if free)"]);
    expect(opened).toEqual([]);
  });

  it("prints the deterministic preferred URL but refuses to launch the browser when no verified daemon is running (--open)", async () => {
    const realRoot = fs.realpathSync(tmp);
    const expectedUrl = `http://localhost:${preferredPortFor(realRoot)}`;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    const status = await runUrlCommand({
      startDir: realRoot,
      env: {},
      fetchImpl: deadFetch,
      open: true,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
    });

    expect(status.alive).toBe(false);
    expect(stdout).toEqual([expectedUrl]);
    expect(stderr).toEqual([
      "  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)",
    ]);
    expect(opened).toEqual([]);
  });

  it("prints the fallback URL without launching the browser when a foreign project's daemon answers on daemon.json's port", async () => {
    const realRoot = fs.realpathSync(tmp);
    writeDaemonJson(realRoot, { pid: 999, port: 3912, projectRoot: realRoot });
    const expectedFallbackUrl = `http://localhost:${preferredPortFor(realRoot)}`;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    const status = await runUrlCommand({
      startDir: realRoot,
      env: {},
      fetchImpl: fakeFetch(3912, { pid: 999, version: "0.1.85", projectRoot: "/other/project" }),
      open: true,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
    });

    expect(status.alive).toBe(false);
    expect(stdout).toEqual([expectedFallbackUrl]);
    expect(stderr).toEqual([
      "  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)",
    ]);
    expect(opened).toEqual([]);
  });

  it("ignores a copied daemon.json whose projectRoot names another directory, even from a nested subdir", async () => {
    const realTmp = fs.realpathSync(tmp);
    const origRoot = path.join(realTmp, "orig");
    const copyRoot = path.join(realTmp, "copy");
    const copySubdir = path.join(copyRoot, "packages", "nested");
    fs.mkdirSync(origRoot, { recursive: true });
    fs.mkdirSync(copySubdir, { recursive: true });
    writeDaemonJson(copyRoot, { pid: 101, port: 3912, projectRoot: origRoot });
    const expectedCopyFallbackUrl = `http://localhost:${preferredPortFor(copyRoot)}`;

    const stdout: string[] = [];
    const stderr: string[] = [];
    const opened: string[] = [];

    const status = await runUrlCommand({
      startDir: copySubdir,
      env: {},
      fetchImpl: fakeFetch(3912, { pid: 101, version: "0.1.85", projectRoot: origRoot }),
      open: true,
      openUrl: (u) => opened.push(u),
      write: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
    });

    expect(status.alive).toBe(false);
    expect(status.projectRoot).toBe(copyRoot);
    expect(stdout).toEqual([expectedCopyFallbackUrl]);
    expect(stderr).toEqual([
      "  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)",
    ]);
    expect(opened).toEqual([]);
  });

  it("sends redirect: 'manual' and refuses redirected /api/daemon-info responses", async () => {
    const realRoot = fs.realpathSync(tmp);
    writeDaemonJson(realRoot, { pid: 101, port: 3912, projectRoot: realRoot });
    const expectedFallbackUrl = `http://localhost:${preferredPortFor(realRoot)}`;

    const seenRedirects: Array<string | undefined> = [];
    const responses: Partial<Response>[] = [
      {
        ok: true,
        status: 302,
        json: async () => ({ pid: 101, version: "0.1.85", projectRoot: realRoot }),
      },
      {
        ok: true,
        type: "opaqueredirect",
        status: 0,
        json: async () => ({ pid: 101, version: "0.1.85", projectRoot: realRoot }),
      },
    ];

    const redirectFetch = (async (url: string | URL, init?: Parameters<typeof fetch>[1]) => {
      if (String(url) !== "http://localhost:3912/api/daemon-info") {
        throw new Error("ECONNREFUSED");
      }
      seenRedirects.push(init?.redirect);
      return (responses.shift() ?? { ok: false, status: 404 }) as Response;
    }) as unknown as typeof fetch;

    for (let i = 0; i < 2; i++) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const opened: string[] = [];

      const status = await runUrlCommand({
        startDir: realRoot,
        env: {},
        fetchImpl: redirectFetch,
        open: true,
        openUrl: (u) => opened.push(u),
        write: (l) => stdout.push(l),
        writeErr: (l) => stderr.push(l),
      });

      expect(status.alive).toBe(false);
      expect(stdout).toEqual([expectedFallbackUrl]);
      expect(stderr).toEqual([
        "  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)",
      ]);
      expect(opened).toEqual([]);
    }

    expect(seenRedirects).toEqual(["manual", "manual"]);
  });

  it("rejects empty or relative projectRoot values from /api/daemon-info without resolving them against cwd", async () => {
    const malformedRoots = ["", ".", "..", "relative/project"];
    let probedCount = 0;

    for (const malformedRoot of malformedRoots) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const opened: string[] = [];

      const status = await runUrlCommand({
        env: {},
        fetchImpl: (async (url: string | URL) => {
          if (/^http:\/\/localhost:\d+\/api\/daemon-info$/.test(String(url))) {
            probedCount += 1;
            return {
              ok: true,
              json: async () => ({ pid: 101, version: "0.1.85", projectRoot: malformedRoot }),
            } as Response;
          }
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
        open: true,
        openUrl: (u) => opened.push(u),
        write: (l) => stdout.push(l),
        writeErr: (l) => stderr.push(l),
      });

      expect(status.alive).toBe(false);
      expect(stdout).toEqual([`http://localhost:${preferredPortFor(status.projectRoot)}`]);
      expect(stderr).toEqual([
        "  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)",
      ]);
      expect(opened).toEqual([]);
    }

    expect(probedCount).toBe(4);
  });
});
