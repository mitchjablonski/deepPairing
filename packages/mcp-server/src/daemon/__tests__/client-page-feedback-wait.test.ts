import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../client.js";
import { z } from "zod";

const sessionId = "standalone-test";
const snapshot = { sessionId, artifact: { id: "page-1" }, comments: [], notes: [], omittedComments: 0, omittedNotes: 0 };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

describe("standalone page feedback wait client", () => {
  it("preserves the passive payload and response", async () => {
    const fetch = vi.fn().mockResolvedValue(json(snapshot));
    vi.stubGlobal("fetch", fetch);
    const client = new DaemonClient(4881, sessionId);
    await expect(client.readStandalonePageFeedback("root", "page-1", new AbortController().signal)).resolves.toEqual(snapshot);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ expectedProjectRoot: "root", artifactId: "page-1" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["feedback_available", "timed_out", "companion_disconnected", "session_ended"])("accepts %s with exact binding and passes cancellation", async (waitStatus) => {
    const response = { ...snapshot, waitStatus, companionSeen: true };
    const fetch = vi.fn().mockResolvedValue(json(response));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(new DaemonClient(4881, sessionId).readStandalonePageFeedback("root", "page-1", signal, 30000)).resolves.toEqual(response);
    expect(fetch.mock.calls[0][1].signal).toBe(signal);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ expectedProjectRoot: "root", artifactId: "page-1", waitMs: 30000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([{}, { waitStatus: "timed_out" }, { waitStatus: "timed_out", companionSeen: "false" }, { waitStatus: "unknown", companionSeen: false }])("refuses incompatible wait metadata %j without retrying or registering", async (metadata) => {
    const fetch = vi.fn().mockResolvedValue(json({ ...snapshot, ...metadata }));
    vi.stubGlobal("fetch", fetch);
    await expect(new DaemonClient(4881, sessionId).readStandalonePageFeedback("root", "page-1", new AbortController().signal, 1)).rejects.toThrow("does not support the standalone page feedback wait protocol");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([{ sessionId: "other" }, { artifact: { id: "other" } }])("refuses a response for another binding %j", async (mismatch) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ...snapshot, waitStatus: "timed_out", companionSeen: false, ...mismatch })));
    await expect(new DaemonClient(4881, sessionId).readStandalonePageFeedback("root", "page-1", new AbortController().signal, 1)).rejects.toThrow("did not confirm the requested standalone session and page");
  });

  it("cancels fetch without retrying or registering", async () => {
    const cancellation = new AbortController();
    const fetch = vi.fn().mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const pending = new DaemonClient(4881, sessionId).readStandalonePageFeedback("root", "page-1", cancellation.signal, 30000);
    cancellation.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports an older daemon's missing route as unsupported", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("404 Not Found", { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await expect(new DaemonClient(4881, sessionId).readStandalonePageFeedback("root", "page-1", new AbortController().signal, 1)).rejects.toThrow("does not support reading standalone page feedback");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("recognizes only the older strict schema's waitMs refusal", async () => {
    const legacy = z.object({ expectedProjectRoot: z.string(), artifactId: z.string() }).strict();
    const parsed = legacy.safeParse({ expectedProjectRoot: "root", artifactId: "page-1", waitMs: 1 });
    if (parsed.success) throw new Error("Legacy schema unexpectedly accepted waitMs");
    const response = () => new Response(JSON.stringify({ error: parsed.error.issues[0].message, code: "validation_error" }), { status: 400 });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => response()));
    const client = new DaemonClient(4881, sessionId);
    await expect(client.readStandalonePageFeedback("root", "page-1", new AbortController().signal, 1)).rejects.toThrow("does not support the standalone page feedback wait protocol");
    await expect(client.readStandalonePageFeedback("root", "page-1", new AbortController().signal)).rejects.toMatchObject({ status: 400, code: "validation_error" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Invalid artifactId", code: "validation_error" }), { status: 400 })));
    await expect(client.readStandalonePageFeedback("root", "page-1", new AbortController().signal, 1)).rejects.toMatchObject({ status: 400, code: "validation_error", message: "[deepPairing] Invalid artifactId" });
  });
});
