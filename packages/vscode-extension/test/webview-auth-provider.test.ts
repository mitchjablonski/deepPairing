/**
 * #762 — the provider's write binding, end to end with fakes: a fake `vscode`
 * (test/fakes/vscode.ts), real daemon.json/sidecar files in a temp dir, and
 * a fake `fetch` standing in for each daemon's /api/daemon-info.
 *
 * The invariant every test checks: a document carries a token only when that
 * token belongs to the daemon whose origin the same document names, and only
 * in a trusted local desktop context.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fakeVscode from "./fakes/vscode";
import { DeepPairingViewProvider } from "../src/webview-provider";
import { WEBVIEW_AUTH_ELEMENT_ID, projectHashOf } from "../src/daemon-binding";

const TOKEN_A = "a".repeat(64);
const TOKEN_A2 = "b".repeat(64);
const TOKEN_B = "c".repeat(64);

interface Daemon { port: number; pid: number; startedAt: string; projectRoot: string; token?: string }

let tmp: string;
let extDir: string;
/** port -> what /api/daemon-info answers (or a pending promise). */
let live: Map<number, Daemon | Promise<Daemon | null>>;
/** A daemon-info probe that times out (no answer at all). */
const TIMEOUT = { port: 0, pid: 0, startedAt: "", projectRoot: "" } as Daemon;
/** #766 review — daemon-info answers 503 and its body stalls. */
const NON_OK_STALLED = { port: 0, pid: -8, startedAt: "", projectRoot: "" } as Daemon;
/** #765 — daemon-info headers arrive, the body read times out. */
const BODY_TIMEOUT = { port: 0, pid: -9, startedAt: "", projectRoot: "" } as Daemon;
/** A daemon-info probe that is answered, but with a 503. */
const NON_OK = { port: 0, pid: -1, startedAt: "", projectRoot: "" } as Daemon;
/** Something else on the port answers with a redirect. */
const REDIRECT = { port: 0, pid: -2, startedAt: "", projectRoot: "" } as Daemon;
/** A rejection that is not a timeout or refusal (e.g. a protocol error). */
const OTHER_FAILURE = { port: 0, pid: -3, startedAt: "", projectRoot: "" } as Daemon;
const fetched: string[] = [];
/** Every probe's init, to pin how the extension calls the daemon. */
const inits: Array<{ url: string; init?: RequestInit }> = [];
/** #765 — per-port override for the token probe (GET /api/files). */
let tokenProbe: Map<number, "timeout" | "typeerror" | "stalled-401" | number>;

function writeDaemonJson(folder: string, d: Daemon, opts: { withToken?: boolean } = {}): void {
  fs.mkdirSync(path.join(folder, ".deeppairing"), { recursive: true });
  const body: Record<string, unknown> = { pid: d.pid, port: d.port, startedAt: d.startedAt, projectRoot: d.projectRoot, version: "0.1.0" };
  if (opts.withToken !== false && d.token) body.authToken = d.token;
  fs.writeFileSync(path.join(folder, ".deeppairing", "daemon.json"), JSON.stringify(body));
}

function info(d: Daemon) {
  return { pid: d.pid, startedAt: d.startedAt, projectRoot: d.projectRoot, projectHash: projectHashOf(d.projectRoot) };
}

/** The binding element's JSON in a document. */
function auth(html: string): Record<string, unknown> | null {
  const m = new RegExp(`<script type="application/json" id="${WEBVIEW_AUTH_ELEMENT_ID}">(.*?)</script>`).exec(html);
  return m ? JSON.parse(m[1]!) : null;
}
function metaOrigin(html: string): string | null {
  return /<meta name="deeppairing-daemon-origin" content="([^"]+)">/.exec(html)?.[1] ?? null;
}
const allTokens = [TOKEN_A, TOKEN_A2, TOKEN_B];
function tokensIn(html: string): string[] { return allTokens.filter((t) => html.includes(t)); }

const flush = () => new Promise((r) => setTimeout(r, 20));

async function open() {
  const view = fakeVscode.fakeWebviewView();
  const provider = new DeepPairingViewProvider(fakeVscode.Uri.file(extDir) as never);
  await provider.resolveWebviewView(view.view as never, {} as never, {} as never);
  return { provider, ...view };
}

beforeEach(() => {
  fakeVscode.resetFakeVscode();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-762-"));
  extDir = path.join(tmp, "ext");
  fs.mkdirSync(path.join(extDir, "web-dist"), { recursive: true });
  fs.writeFileSync(path.join(extDir, "web-dist", "index.html"), "<!doctype html><html><head><title>x</title></head><body><div id=\"root\"></div></body></html>");
  live = new Map();
  fetched.length = 0;
  inits.length = 0;
  tokenProbe = new Map();
  vi.stubEnv("XDG_RUNTIME_DIR", path.join(tmp, "xdg"));
  vi.stubEnv("TMPDIR", path.join(tmp, "tmpdir"));
  vi.stubEnv("DEEPPAIRING_DEV", "");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    fetched.push(url);
    inits.push({ url, init });
    const port = Number(new URL(url).port);
    const d = await live.get(port);
    // Node's fetch: a refused connection rejects with cause.code ECONNREFUSED.
    if (!d) throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    if (d === TIMEOUT) throw new DOMException("timed out", "TimeoutError");
    if (d === NON_OK) return new Response("busy", { status: 503 });
    if (d === REDIRECT) {
      if (init?.redirect !== "manual") throw new TypeError("fetch failed");
      return new Response(null, { status: 302, headers: { location: "http://example.test/" } });
    }
    if (d === OTHER_FAILURE) throw new TypeError("fetch failed");
    if (new URL(url).pathname === "/api/files") {
      // The daemon's bearer gate: 401 for a wrong token, else the handler's
      // 400 for the missing `path`.
      const override = tokenProbe.get(port);
      if (override === "timeout") throw new DOMException("timed out", "TimeoutError");
      if (override === "typeerror") throw new TypeError("fetch failed");
      // Headers answered 401; the body never arrives (cancel never settles).
      if (override === "stalled-401") return { status: 401, ok: false, body: { cancel: () => new Promise(() => {}) } } as unknown as Response;
      if (typeof override === "number") return new Response("{}", { status: override });
      const auth = new Headers(init?.headers).get("Authorization");
      return new Response("{}", { status: auth === `Bearer ${d.token}` ? 400 : 401 });
    }
    if (d === NON_OK_STALLED) {
      // #766 review — non-OK headers, then the body read times out.
      return { status: 503, ok: false, body: { cancel: () => Promise.resolve() }, json: () => Promise.reject(new DOMException("timed out", "TimeoutError")) } as unknown as Response;
    }
    if (d === BODY_TIMEOUT) {
      // Headers arrived; the body read times out.
      return { status: 200, ok: true, json: () => Promise.reject(new DOMException("timed out", "TimeoutError")) } as unknown as Response;
    }
    return new Response(JSON.stringify(info(d)));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function folder(name: string): string {
  const p = path.join(tmp, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** Every document ever rendered keeps the invariant. */
function expectNoCrossBinding(htmls: string[], owners: Record<string, number>): void {
  for (const html of htmls) {
    for (const t of tokensIn(html)) {
      expect(metaOrigin(html), "a token rendered with another daemon's origin").toBe(`http://localhost:${owners[t]}`);
      expect(auth(html)?.origin).toBe(`http://localhost:${owners[t]}`);
    }
  }
}

describe("#762 provider write binding", () => {
  it("a trusted local daemon binds: its token, origin and project hash, only in the auth element", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA);
    live.set(29101, dA);
    fakeVscode.setFolders([a]);
    const v = await open();
    expect(v.htmls).toHaveLength(1);
    expect(auth(v.webview.html)).toEqual({ origin: "http://localhost:29101", projectHash: projectHashOf(a), token: TOKEN_A });
    // Only once, and not in the CSP.
    expect(v.webview.html.split(TOKEN_A)).toHaveLength(2);
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(v.webview.html)?.[1] ?? "";
    expect(csp).not.toContain(TOKEN_A);
    expect(fetched).toEqual(["http://localhost:29101/api/daemon-info", "http://localhost:29101/api/files"]);
    expect(JSON.stringify(v.webview.posted)).not.toContain(TOKEN_A);
  });

  it("a heartbeat rewrite does not rebuild; a same-port restart rebinds to the new token", async () => {
    const a = folder("a");
    const d1: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, d1);
    live.set(29101, d1);
    fakeVscode.setFolders([a]);
    const v = await open();

    writeDaemonJson(a, d1);
    fakeVscode.fireWatchers("change");
    await flush();
    expect(v.htmls).toHaveLength(1);

    const d2: Daemon = { port: 29101, pid: 202, startedAt: "t2", projectRoot: a, token: TOKEN_A2 };
    writeDaemonJson(a, d2);
    live.set(29101, d2);
    fakeVscode.fireWatchers("change");
    await flush();
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A2);
    expect(tokensIn(v.webview.html)).toEqual([TOKEN_A2]);
  });

  it("daemon removal withdraws the credential", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA);
    live.set(29101, dA);
    fakeVscode.setFolders([a]);
    const v = await open();
    fs.rmSync(path.join(a, ".deeppairing", "daemon.json"));
    live.delete(29101);
    fakeVscode.fireWatchers("del");
    await flush();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-daemon" });
    expect(tokensIn(v.webview.html)).toEqual([]);
  });

  it("multi-root switch: A's token never rides B's origin, and B binds to its own", async () => {
    const a = folder("a");
    const b = folder("b");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    const dB: Daemon = { port: 29102, pid: 102, startedAt: "t1", projectRoot: b, token: TOKEN_B };
    writeDaemonJson(b, dB);
    writeDaemonJson(a, dA); // A is freshest
    live.set(29101, dA);
    live.set(29102, dB);
    fakeVscode.setFolders([a, b]);
    const v = await open();
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A);

    fs.rmSync(path.join(a, ".deeppairing", "daemon.json"));
    fakeVscode.fireWatchers("del");
    await flush();
    expect(metaOrigin(v.webview.html)).toBe("http://localhost:29102");
    expect(auth(v.webview.html)?.token).toBe(TOKEN_B);
    expectNoCrossBinding(v.htmls, { [TOKEN_A]: 29101, [TOKEN_B]: 29102 });
  });

  it("a stale verification result after a switch is dropped", async () => {
    const a = folder("a");
    const d1: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, d1);
    live.set(29101, d1);
    fakeVscode.setFolders([a]);
    const v = await open();

    // Restart on the same port, but its identity answer is slow.
    const d2: Daemon = { port: 29101, pid: 202, startedAt: "t2", projectRoot: a, token: TOKEN_A2 };
    let answer!: (d: Daemon | null) => void;
    live.set(29101, new Promise((r) => { answer = r; }));
    writeDaemonJson(a, d2);
    fakeVscode.fireWatchers("change");
    await flush();
    // Then the daemon disappears before the slow answer lands.
    fs.rmSync(path.join(a, ".deeppairing", "daemon.json"));
    fakeVscode.fireWatchers("del");
    await flush();
    answer(d2);
    await flush();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-daemon" });
    expect(tokensIn(v.webview.html)).toEqual([]);
  });

  it("stale discovery (another daemon answers the port) and a wrong project fail closed", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA);
    live.set(29101, { ...dA, pid: 999, startedAt: "t9" });
    fakeVscode.setFolders([a]);
    let v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });

    live.set(29101, { ...dA, projectRoot: path.join(tmp, "other") });
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });

    live.delete(29101);
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
    expect(tokensIn(v.htmls.join(""))).toEqual([]);
  });

  it("a token held in the sidecar binds only when the sidecar names the same daemon", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA, { withToken: false });
    live.set(29101, dA);
    fakeVscode.setFolders([a]);
    let v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-credential" });

    const sidecarDir = path.join(tmp, "xdg", "deeppairing");
    fs.mkdirSync(sidecarDir, { recursive: true });
    const sidecar = path.join(sidecarDir, `${projectHashOf(a)}.json`);
    fs.writeFileSync(sidecar, JSON.stringify({ authToken: TOKEN_A, pid: 555, port: 29101, projectRoot: a }));
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-credential" });

    fs.writeFileSync(sidecar, JSON.stringify({ authToken: TOKEN_A, pid: 101, port: 29101, projectRoot: a }));
    v = await open();
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A);

    // A symlinked sidecar is refused.
    fs.rmSync(sidecar);
    const elsewhere = path.join(tmp, "elsewhere.json");
    fs.writeFileSync(elsewhere, JSON.stringify({ authToken: TOKEN_A, pid: 101, port: 29101, projectRoot: a }));
    fs.symlinkSync(elsewhere, sidecar);
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-credential" });
  });

  it("remote, web, untrusted and dev contexts emit no credential; granting trust binds", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA);
    live.set(29101, dA);
    fakeVscode.setFolders([a]);

    fakeVscode.setRemoteName("ssh-remote");
    let v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "remote" });
    fakeVscode.setRemoteName(undefined);

    fakeVscode.setUiKind(fakeVscode.UIKind.Web);
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "remote" });
    fakeVscode.setUiKind(fakeVscode.UIKind.Desktop);

    vi.stubEnv("DEEPPAIRING_DEV", "true");
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "dev" });
    vi.stubEnv("DEEPPAIRING_DEV", "");

    fakeVscode.setTrusted(false);
    v = await open();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "untrusted" });
    expect(tokensIn(v.htmls.join(""))).toEqual([]);
    // None of these contexts even asked the daemon.
    expect(fetched).toEqual([]);

    fakeVscode.grantTrust();
    await flush();
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
  });

  it("review P2-1: a heartbeat whose probe fails keeps the binding: exactly one document", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA);
    live.set(29101, dA);
    fakeVscode.setFolders([a]);
    const v = await open();

    live.set(29101, TIMEOUT);
    writeDaemonJson(a, dA);
    fakeVscode.fireWatchers("change");
    await flush();
    live.set(29101, dA);
    writeDaemonJson(a, dA);
    fakeVscode.fireWatchers("change");
    await flush();
    expect(v.htmls).toHaveLength(1);
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A);

    // A failed probe does NOT shield a real restart.
    const d2: Daemon = { port: 29101, pid: 202, startedAt: "t2", projectRoot: a, token: TOKEN_A2 };
    live.set(29101, TIMEOUT);
    writeDaemonJson(a, d2);
    fakeVscode.fireWatchers("change");
    await flush();
    expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
    expect(tokensIn(v.webview.html)).toEqual([]);
  });

  it("review P3-2: a stale XDG sidecar does not hide the live tmpdir one", async () => {
    const a = folder("a");
    const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
    writeDaemonJson(a, dA, { withToken: false });
    live.set(29101, dA);
    fakeVscode.setFolders([a]);
    const name = `${projectHashOf(a)}.json`;
    for (const [dir, body] of [
      [path.join(tmp, "xdg", "deeppairing"), { authToken: TOKEN_B, pid: 999, port: 29101, projectRoot: a }],
      [path.join(tmp, "tmpdir", "deeppairing"), { authToken: TOKEN_A, pid: 101, port: 29101, projectRoot: a }],
    ] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
    }
    const v = await open();
    expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
    expect(tokensIn(v.webview.html)).toEqual([TOKEN_A]);
  });

  describe("#764 cross-review lifecycle", () => {
    async function boundA() {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      live.set(29101, dA);
      fakeVscode.setFolders([a]);
      const v = await open();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
      return { a, dA, v };
    }
    function pending() {
      let settle!: (d: Daemon | null) => void;
      const p = new Promise<Daemon | null>((r) => { settle = r; });
      return { p, settle };
    }

    it("P2-1: a known same-port change withdraws before the replacement probe answers", async () => {
      const { a, v } = await boundA();
      const probe = pending();
      live.set(29101, probe.p);
      const d2: Daemon = { port: 29101, pid: 202, startedAt: "t2", projectRoot: a, token: TOKEN_A2 };
      writeDaemonJson(a, d2);
      fakeVscode.fireWatchers("change");
      await flush();
      // The probe is still pending; the old credential is already gone.
      expect(tokensIn(v.webview.html)).toEqual([]);
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
      probe.settle(d2);
      await flush();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A2);
    });

    it("P2-1: a token rotated in daemon.json (same pid) withdraws before the probe answers", async () => {
      const { a, dA, v } = await boundA();
      const probe = pending();
      live.set(29101, probe.p);
      writeDaemonJson(a, { ...dA, token: TOKEN_A2 });
      fakeVscode.fireWatchers("change");
      await flush();
      expect(tokensIn(v.webview.html)).toEqual([]);
      // #765 — the daemon must actually hold the new token (it answers the
      // token probe); a daemon still holding the old one would reject it.
      probe.settle({ ...dA, token: TOKEN_A2 });
      await flush();
      expect(tokensIn(v.webview.html)).toEqual([TOKEN_A2]);
    });

    for (const outcome of ["success", "no response"] as const) {
      it(`P2-2: rotation during a pending ${outcome} probe never keeps or publishes the old token`, async () => {
        const { a, dA, v } = await boundA();
        const probe = pending();
        live.set(29101, probe.p);
        writeDaemonJson(a, dA); // heartbeat: same identity, probe starts
        fakeVscode.fireWatchers("change");
        await flush();
        expect(tokensIn(v.webview.html)).toEqual([TOKEN_A]);
        writeDaemonJson(a, { ...dA, token: TOKEN_A2 }); // rotated mid-probe, no event yet
        probe.settle(outcome === "success" ? dA : TIMEOUT);
        await flush();
        expect(tokensIn(v.webview.html)).toEqual([]);
      });

      it(`P2-2: removal during a pending ${outcome} probe withdraws`, async () => {
        const { a, dA, v } = await boundA();
        const probe = pending();
        live.set(29101, probe.p);
        writeDaemonJson(a, dA);
        fakeVscode.fireWatchers("change");
        await flush();
        fs.rmSync(path.join(a, ".deeppairing", "daemon.json")); // no event yet
        probe.settle(outcome === "success" ? dA : TIMEOUT);
        await flush();
        expect(tokensIn(v.webview.html)).toEqual([]);
      });
    }

    it("P2-2: an answered non-OK probe on a heartbeat withdraws (only no response keeps)", async () => {
      const { a, dA, v } = await boundA();
      live.set(29101, NON_OK);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
      expect(tokensIn(v.webview.html)).toEqual([]);
    });

    it.each([["a redirect", REDIRECT], ["an unclassified fetch failure", OTHER_FAILURE]] as const)(
      "#764 review P3: %s on a heartbeat is not 'no response' and withdraws", async (_label, outcome) => {
        const { a, dA, v } = await boundA();
        live.set(29101, outcome);
        writeDaemonJson(a, dA);
        fakeVscode.fireWatchers("change");
        await flush();
        expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
        expect(tokensIn(v.webview.html)).toEqual([]);
      });

    it("#764 review P3: a refused connection on a heartbeat keeps the unchanged binding", async () => {
      const { a, dA, v } = await boundA();
      const docs = v.htmls.length;
      live.delete(29101);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
      expect(v.htmls.length).toBe(docs);
    });

    it("P2-3: removing the folder that supplied the daemon revokes its credential with no daemon-file event", async () => {
      const a = folder("a");
      const b = folder("b");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      const dB: Daemon = { port: 29102, pid: 102, startedAt: "t1", projectRoot: b, token: TOKEN_B };
      writeDaemonJson(b, dB);
      writeDaemonJson(a, dA);
      live.set(29101, dA);
      live.set(29102, dB);
      fakeVscode.setFolders([a, b]);
      const v = await open();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
      expect(fakeVscode.liveWatcherCount()).toBe(2);

      fakeVscode.changeFolders([b]); // A's daemon.json still exists on disk
      await flush();
      expect(tokensIn(v.webview.html)).not.toContain(TOKEN_A);
      expect(auth(v.webview.html)?.token).toBe(TOKEN_B);
      expect(metaOrigin(v.webview.html)).toBe("http://localhost:29102");
      expect(fakeVscode.liveWatcherCount()).toBe(1);
      expectNoCrossBinding(v.htmls, { [TOKEN_A]: 29101, [TOKEN_B]: 29102 });

      fakeVscode.changeFolders([]);
      await flush();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "no-daemon" });
      expect(fakeVscode.liveWatcherCount()).toBe(0);
    });
  });

  describe("#765 follow-ups", () => {
    async function boundA() {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      live.set(29101, dA);
      fakeVscode.setFolders([a]);
      const v = await open();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
      return { a, dA, v };
    }

    it("item 1: a token the verified daemon rejects (401) is never handed over", async () => {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      // The daemon on the port is the right one, but holds a different token.
      live.set(29101, { ...dA, token: TOKEN_B });
      fakeVscode.setFolders([a]);
      const v = await open();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "credential-rejected" });
      expect(tokensIn(v.htmls.join(""))).toEqual([]);
      // The probe carried the candidate token and the project hash, nothing else.
      const probe = inits.find((p) => p.url.endsWith("/api/files"))!;
      expect(probe.url).toBe("http://localhost:29101/api/files");
      const h = new Headers(probe.init?.headers);
      expect(h.get("Authorization")).toBe(`Bearer ${TOKEN_A}`);
      expect(h.get("X-Project-Hash")).toBe(projectHashOf(a));
      expect(inits.filter((p) => p.url.endsWith("/api/files"))).toHaveLength(1);
      const identities = inits.filter((p) => p.url.endsWith("/api/daemon-info"));
      expect(identities).toHaveLength(2);
      for (const request of identities) expect(new Headers(request.init?.headers).has("Authorization")).toBe(false);
    });

    it("#767 a same-port replacement between identity and token probes reports unverified", async () => {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      const dB: Daemon = { ...dA, pid: 202, startedAt: "t2", token: TOKEN_B };
      writeDaemonJson(a, dA);
      fakeVscode.setFolders([a]);
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      let replaced = false;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        if (url.endsWith("/api/files")) {
          replaced = true;
          return new Response("{}", { status: 401 });
        }
        return new Response(JSON.stringify(info(replaced ? dB : dA)));
      });
      const v = await open();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
      expect(tokensIn(v.htmls.join(""))).toEqual([]);
      expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
        "/api/daemon-info", "/api/files", "/api/daemon-info",
      ]);
      expect(new Headers(requests[2]!.init?.headers).has("Authorization")).toBe(false);
    });

    /** The provider's current binding (to tell silence from an answered
     *  failure where the rendered document is the same "unverified"). */
    const bindingOf = (v: { provider: unknown }) => (v.provider as { binding: Record<string, unknown> }).binding;
    const authorizedProbes = (token: string) =>
      inits.filter((p) => p.url.endsWith("/api/files") && new Headers(p.init?.headers).get("Authorization") === `Bearer ${token}`);

    it("item 1: token-probe silence is a probe failure; a 500 or a non-timeout rejection is an answered failure", async () => {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      live.set(29101, dA);
      fakeVscode.setFolders([a]);
      tokenProbe.set(29101, "timeout");
      let v = await open();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
      expect(bindingOf(v).probeFailed).toBeDefined();
      // Then the daemon answers: bound.
      tokenProbe.delete(29101);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);

      for (const override of [500, "typeerror"] as const) {
        tokenProbe.set(29101, override);
        v = await open();
        expect(auth(v.webview.html), String(override)).toEqual({ writes: "unavailable", reason: "unverified" });
        expect(bindingOf(v).probeFailed, String(override)).toBeUndefined();
      }
    });

    it("review P3-3: an unchanged bound binding is not re-probed with the token on heartbeats", async () => {
      const { a, dA } = await boundA();
      expect(authorizedProbes(TOKEN_A)).toHaveLength(1);
      for (let i = 0; i < 3; i++) {
        writeDaemonJson(a, dA);
        fakeVscode.fireWatchers("change");
        await flush();
      }
      expect(authorizedProbes(TOKEN_A)).toHaveLength(1);
      expect(inits.filter((p) => p.url.endsWith("/api/daemon-info")).length).toBe(4);
    });

    it("review P2-1: a token probe answered 401 is decided from headers; a stalled body is never awaited", async () => {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      live.set(29101, dA);
      fakeVscode.setFolders([a]);
      tokenProbe.set(29101, "stalled-401");
      const v = await open();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "credential-rejected" });
    });

    it("review P2-1: non-OK daemon-info headers with a stalled body withdraw (not silence)", async () => {
      const { a, dA, v } = await boundA();
      live.set(29101, NON_OK_STALLED);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      expect(auth(v.webview.html)).toEqual({ writes: "unavailable", reason: "unverified" });
      expect(tokensIn(v.webview.html)).toEqual([]);
    });

    function deferred() {
      let settle!: (d: Daemon | null) => void;
      const p = new Promise<Daemon | null>((r) => { settle = r; });
      return { p, settle };
    }

    it("review P2-2 (a): a token rotated during the identity request is never sent", async () => {
      const a = folder("a");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      writeDaemonJson(a, dA);
      fakeVscode.setFolders([a]);
      const v = await open(); // daemon not answering yet: no binding
      expect(tokensIn(v.webview.html)).toEqual([]);

      const identity = deferred();
      live.set(29101, identity.p);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      writeDaemonJson(a, { ...dA, token: TOKEN_A2 }); // rotated, no event yet
      identity.settle({ ...dA, token: TOKEN_A2 });
      await flush();
      expect(authorizedProbes(TOKEN_A)).toEqual([]);
      expect(tokensIn(v.webview.html)).not.toContain(TOKEN_A);
    });

    it("review P2-2 (b): the supplying folder removed during the identity request: no authenticated request", async () => {
      const a = folder("a");
      const b = folder("b");
      const dA: Daemon = { port: 29101, pid: 101, startedAt: "t1", projectRoot: a, token: TOKEN_A };
      const dB: Daemon = { port: 29102, pid: 102, startedAt: "t1", projectRoot: b, token: TOKEN_B };
      writeDaemonJson(b, dB);
      writeDaemonJson(a, dA); // A is freshest: followed
      live.set(29102, dB);
      fakeVscode.setFolders([a, b]);
      const v = await open(); // A not answering yet
      expect(metaOrigin(v.webview.html)).toBe("http://localhost:29101");

      const identity = deferred();
      live.set(29101, identity.p);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      fakeVscode.changeFolders([b]); // A's daemon.json still exists on disk
      await flush();
      identity.settle(dA);
      await flush();
      expect(authorizedProbes(TOKEN_A)).toEqual([]);
      expect(auth(v.webview.html)?.token).toBe(TOKEN_B);
      expectNoCrossBinding(v.htmls, { [TOKEN_A]: 29101, [TOKEN_B]: 29102 });
    });

    it("item 4: daemon-info headers in time but a timed-out body is silence: the binding is kept", async () => {
      const { a, dA, v } = await boundA();
      live.set(29101, BODY_TIMEOUT);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      live.set(29101, dA);
      writeDaemonJson(a, dA);
      fakeVscode.fireWatchers("change");
      await flush();
      expect(v.htmls).toHaveLength(1);
      expect(auth(v.webview.html)?.token).toBe(TOKEN_A);
    });

    it("item 8: every probe asks for redirect: manual (and carries a timeout)", async () => {
      await boundA();
      expect(inits.length).toBeGreaterThanOrEqual(2);
      for (const p of inits) {
        expect(p.init?.redirect, p.url).toBe("manual");
        expect(p.init?.signal, p.url).toBeInstanceOf(AbortSignal);
      }
      expect(inits.map((p) => new URL(p.url).pathname).sort()).toEqual(["/api/daemon-info", "/api/files"]);
    });
  });
});
