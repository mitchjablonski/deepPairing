import { describe, expect, it } from "vitest";
import * as path from "node:path";
import {
  boundIdentity, bindingForDocument, bindingKey, bindingStillCurrent, contextGate, keepBinding, escapeJsonForHtml, parseDiscovery, projectHashOf, resolveBinding, sidecarCandidates,
  webviewAuthTag, type BindingDeps, type DaemonDiscovery,
} from "../src/daemon-binding";
import { projectHashOf as daemonProjectHashOf } from "../../mcp-server/src/project-root";

const TOKEN = "f".repeat(64);
const LOCAL = { remoteName: undefined, webUi: false, trusted: true, dev: false };
const d: DaemonDiscovery = { file: "/w/.deeppairing/daemon.json", pid: 7, port: 29200, startedAt: "s", projectRoot: "/w", authToken: TOKEN, mtimeMs: 0 };
const okInfo = { pid: 7, startedAt: "s", projectRoot: "/w", projectHash: projectHashOf("/w") };

function deps(over: Partial<BindingDeps> = {}): BindingDeps {
  return {
    readDiscovery: () => d,
    readSidecars: () => [],
    fetchDaemonInfo: async () => ({ status: 200, body: okInfo }),
    probeToken: async () => ({ status: 400 }),
    ...over,
  };
}

describe("#762 daemon-binding", () => {
  it("derives the project hash exactly as the daemon does", () => {
    for (const root of ["/w", "/home/u/proj", "C:\\\\Users\\\\x"]) expect(projectHashOf(root)).toBe(daemonProjectHashOf(root));
  });

  it("looks for the sidecar where the daemon writes it", () => {
    expect(sidecarCandidates("/w", "/run/user/1", "/tmp")).toEqual([
      path.join("/run/user/1", "deeppairing", `${projectHashOf("/w")}.json`),
      path.join("/tmp", "deeppairing", `${projectHashOf("/w")}.json`),
    ]);
    expect(sidecarCandidates("/w", "relative", "/tmp")).toEqual([path.join("/tmp", "deeppairing", `${projectHashOf("/w")}.json`)]);
  });

  it("requires every identity field in daemon.json", () => {
    expect(parseDiscovery({ pid: 7, port: 29200, startedAt: "s", projectRoot: "/w", authToken: TOKEN }, "f", 1)).toMatchObject({ authToken: TOKEN });
    expect(parseDiscovery({ pid: 7, port: 29200, startedAt: "s", projectRoot: "/w", authToken: "short" }, "f", 1)?.authToken).toBeUndefined();
    for (const bad of [{ port: 29200, startedAt: "s", projectRoot: "/w" }, { pid: 7, startedAt: "s", projectRoot: "/w" },
      { pid: 7, port: 29200, projectRoot: "/w" }, { pid: 7, port: 29200, startedAt: "s" }, null]) {
      expect(parseDiscovery(bad, "f", 1)).toBeNull();
    }
  });

  it("gates remote, web, untrusted and dev contexts before anything else", async () => {
    expect(contextGate(LOCAL)).toBeNull();
    expect(contextGate({ ...LOCAL, remoteName: "wsl" })).toBe("remote");
    expect(contextGate({ ...LOCAL, webUi: true })).toBe("remote");
    expect(contextGate({ ...LOCAL, trusted: false })).toBe("untrusted");
    expect(contextGate({ ...LOCAL, dev: true })).toBe("dev");
    let asked = false;
    const r = await resolveBinding(d, { ...LOCAL, remoteName: "ssh-remote" }, deps({ fetchDaemonInfo: async () => { asked = true; return { status: 200, body: okInfo }; } }));
    expect(r).toEqual({ kind: "unavailable", reason: "remote" });
    expect(asked).toBe(false);
  });

  it("binds only when the destination reports the same daemon and project", async () => {
    expect(await resolveBinding(d, LOCAL, deps())).toMatchObject({ kind: "bound", binding: { origin: "http://localhost:29200", token: TOKEN, projectHash: projectHashOf("/w") } });
    for (const wrong of [{ pid: 8 }, { startedAt: "s2" }, { projectRoot: "/other" }, { projectHash: "00000000" }]) {
      expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => ({ status: 200, body: { ...okInfo, ...wrong } }) })), JSON.stringify(wrong))
        .toEqual({ kind: "unavailable", reason: "unverified" });
    }
    expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => { throw new Error("down"); } })))
      .toMatchObject({ kind: "unavailable", reason: "unverified", probeFailed: { pid: 7, port: 29200 } });
    expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => null })))
      .toMatchObject({ kind: "unavailable", reason: "unverified", probeFailed: { pid: 7 } });
    // An ANSWERED non-OK response is a verification failure, not "no response".
    expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => ({ status: 503, body: okInfo }) })))
      .toEqual({ kind: "unavailable", reason: "unverified" });
    expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => ({ status: 200, body: null }) })))
      .toEqual({ kind: "unavailable", reason: "unverified" });
  });

  it("a restart while verifying (daemon.json re-read names another daemon) fails closed", async () => {
    expect(await resolveBinding(d, LOCAL, deps({ readDiscovery: () => ({ ...d, pid: 9 }) }))).toEqual({ kind: "unavailable", reason: "unverified" });
    expect(await resolveBinding(d, LOCAL, deps({ readDiscovery: () => null }))).toEqual({ kind: "unavailable", reason: "unverified" });
  });

  it("takes a sidecar token only when it names the same pid, port and project", async () => {
    const noToken = { ...d, authToken: undefined };
    const sidecar = { authToken: TOKEN, pid: 7, port: 29200, projectRoot: "/w" };
    expect((await resolveBinding(noToken, LOCAL, deps({ readSidecars: () => [sidecar] }))).kind).toBe("bound");
    // A stale first candidate (XDG) must not hide the live second one (tmp).
    expect((await resolveBinding(noToken, LOCAL, deps({ readSidecars: () => [{ ...sidecar, pid: 99, authToken: "9".repeat(64) }, sidecar] })))).toMatchObject({ kind: "bound", binding: { token: TOKEN } });
    for (const wrong of [{ pid: 8 }, { port: 1 }, { projectRoot: "/other" }, { authToken: "x" }]) {
      expect(await resolveBinding(noToken, LOCAL, deps({ readSidecars: () => [{ ...sidecar, ...wrong }] })), JSON.stringify(wrong))
        .toEqual({ kind: "unavailable", reason: "no-credential" });
    }
    expect(await resolveBinding(null, LOCAL, deps())).toEqual({ kind: "unavailable", reason: "no-daemon" });
  });

  it("the key changes on rotation or restart and never contains the token", async () => {
    const r = await resolveBinding(d, LOCAL, deps());
    const rotated = { ...d, authToken: "e".repeat(64) };
    const r2 = await resolveBinding(rotated, LOCAL, deps({ readDiscovery: () => rotated }));
    expect(bindingKey(r)).not.toBe(bindingKey(r2));
    expect(bindingKey(r)).toBe(bindingKey(await resolveBinding(d, LOCAL, deps())));
    expect(bindingKey(r)).not.toContain(TOKEN);
  });

  it("the tag is escaped, non-executable JSON; only a bound result carries a token", async () => {
    expect(escapeJsonForHtml({ x: "</script><!--&\u2028" })).toBe('{"x":"\\u003c/script\\u003e\\u003c!--\\u0026\\u2028"}');
    const bound = webviewAuthTag(await resolveBinding(d, LOCAL, deps()));
    expect(bound).toMatch(/^<script type="application\/json" id="deeppairing-webview-auth">\{.*\}<\/script>$/);
    expect(bound).toContain(TOKEN);
    expect(webviewAuthTag({ kind: "unavailable", reason: "remote" })).toBe(
      '<script type="application/json" id="deeppairing-webview-auth">{"writes":"unavailable","reason":"remote"}</script>');
  });

  it("post-probe re-read: a token rotated or removed during the probe never publishes or keeps the old one", async () => {
    const rotated = { ...d, authToken: "e".repeat(64) };
    for (const fetchDaemonInfo of [async () => ({ status: 200, body: okInfo }), async () => null]) {
      expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo, readDiscovery: () => rotated })))
        .toEqual({ kind: "unavailable", reason: "unverified" });
      expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo, readDiscovery: () => ({ ...d, authToken: undefined }) })))
        .toEqual({ kind: "unavailable", reason: "unverified" });
      expect(await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo, readDiscovery: () => null })))
        .toEqual({ kind: "unavailable", reason: "unverified" });
    }
  });

  it("keepBinding: only a no-response result for exactly the bound identity and token keeps a binding", async () => {
    const bound = await resolveBinding(d, LOCAL, deps());
    const noResponse = await resolveBinding(d, LOCAL, deps({ fetchDaemonInfo: async () => null }));
    expect(keepBinding(bound, noResponse)).toBe(true);
    for (const changed of [{ pid: 8 }, { startedAt: "s2" }, { port: 1 }, { projectRoot: "/x" }, { authToken: "e".repeat(64) }]) {
      const other = { ...d, ...changed };
      const r = await resolveBinding(other, LOCAL, deps({ fetchDaemonInfo: async () => null, readDiscovery: () => other }));
      expect(keepBinding(bound, r), JSON.stringify(changed)).toBe(false);
    }
    expect(keepBinding(bound, { kind: "unavailable", reason: "unverified" })).toBe(false);
    expect(keepBinding({ kind: "unavailable", reason: "no-daemon" }, noResponse)).toBe(false);
  });

  it("bindingStillCurrent: a known change of identity or token is visible before any probe", async () => {
    const bound = await resolveBinding(d, LOCAL, deps());
    const none = { readSidecars: () => [] };
    expect(bindingStillCurrent(bound, d, none)).toBe(true);
    for (const changed of [{ pid: 8 }, { startedAt: "s2" }, { port: 1 }, { projectRoot: "/x" }, { authToken: "e".repeat(64) }, { authToken: undefined }]) {
      expect(bindingStillCurrent(bound, { ...d, ...changed }, none), JSON.stringify(changed)).toBe(false);
    }
    expect(bindingStillCurrent(bound, null, none)).toBe(false);
    expect(bindingStillCurrent({ kind: "unavailable", reason: "no-daemon" }, null, none)).toBe(true);
  });

  it("bindingForDocument: a credential only rides a document naming its own port", async () => {
    const bound = await resolveBinding(d, LOCAL, deps());
    expect(bindingForDocument(bound, 29200)).toBe(bound);
    expect(bindingForDocument(bound, 29201)).toEqual({ kind: "unavailable", reason: "unverified" });
    expect(bindingForDocument(bound, null)).toEqual({ kind: "unavailable", reason: "unverified" });
    const none = { kind: "unavailable", reason: "remote" } as const;
    expect(bindingForDocument(none, 29200)).toBe(none);
  });

  it("#765 token acceptance: 401 is credential-rejected, silence keeps the rule, anything but 400 withdraws", async () => {
    expect(await resolveBinding(d, LOCAL, deps({ probeToken: async () => ({ status: 401 }) })))
      .toEqual({ kind: "unavailable", reason: "credential-rejected" });
    for (const probeToken of [async () => null, async () => { throw new Error("timeout"); }]) {
      expect(await resolveBinding(d, LOCAL, deps({ probeToken })))
        .toMatchObject({ kind: "unavailable", reason: "unverified", probeFailed: { pid: 7 } });
    }
    for (const status of [200, 403, 500, 302, 0]) {
      expect(await resolveBinding(d, LOCAL, deps({ probeToken: async () => ({ status }) })), String(status))
        .toEqual({ kind: "unavailable", reason: "unverified" });
    }
    expect((await resolveBinding(d, LOCAL, deps())).kind).toBe("bound");
  });

  it("#765 the token probe runs only against a verified identity, with the candidate token and hash", async () => {
    const calls: unknown[][] = [];
    const probeToken = async (...args: unknown[]) => { calls.push(args); return { status: 400 }; };
    await resolveBinding(d, LOCAL, deps({ probeToken, fetchDaemonInfo: async () => ({ status: 200, body: { ...okInfo, pid: 8 } }) }));
    await resolveBinding(d, LOCAL, deps({ probeToken, fetchDaemonInfo: async () => null }));
    expect(calls).toEqual([]);
    await resolveBinding(d, LOCAL, deps({ probeToken }));
    expect(calls).toEqual([[29200, TOKEN, projectHashOf("/w")]]);
  });

  it("#767 a replacement on the same port during the token probe is unverified, not credential-rejected", async () => {
    const calls: string[] = [];
    let replacement = false;
    const result = await resolveBinding(d, LOCAL, deps({
      fetchDaemonInfo: async () => {
        calls.push("identity");
        return { status: 200, body: replacement ? { ...okInfo, pid: 8, startedAt: "replacement" } : okInfo };
      },
      probeToken: async () => { calls.push("token"); replacement = true; return { status: 401 }; },
    }));
    expect(result).toEqual({ kind: "unavailable", reason: "unverified" });
    expect(calls).toEqual(["identity", "token", "identity"]);
  });

  it("#767 a genuine rejection by the same verified daemon rechecks identity once without resending the token", async () => {
    const calls: string[] = [];
    expect(await resolveBinding(d, LOCAL, deps({
      fetchDaemonInfo: async () => { calls.push("identity"); return { status: 200, body: okInfo }; },
      probeToken: async () => { calls.push("token"); return { status: 401 }; },
    }))).toEqual({ kind: "unavailable", reason: "credential-rejected" });
    expect(calls).toEqual(["identity", "token", "identity"]);
  });

  it.each(["silence", "error", "non-OK", "invalid-body"])("#767 an unverifiable rejection peer (%s) stays unverified", async (failure) => {
    let identities = 0;
    let tokens = 0;
    expect(await resolveBinding(d, LOCAL, deps({
      fetchDaemonInfo: async () => {
        if (++identities === 1) return { status: 200, body: okInfo };
        if (failure === "error") throw new Error("connection refused");
        if (failure === "silence") return null;
        return failure === "non-OK" ? { status: 503, body: okInfo } : { status: 200, body: null };
      },
      probeToken: async () => { tokens++; return { status: 401 }; },
    }))).toEqual({ kind: "unavailable", reason: "unverified" });
    expect(identities).toBe(2);
    expect(tokens).toBe(1);
  });

  it.each(["selection", "token", "removal"])("#767 revalidates current selection and fresh discovery after the awaited rejection identity recheck (%s)", async (change) => {
    let completeRecheck!: (answer: { status: number; body: unknown }) => void;
    let recheckStarted!: () => void;
    const started = new Promise<void>((resolve) => { recheckStarted = resolve; });
    const recheck = new Promise<{ status: number; body: unknown }>((resolve) => { completeRecheck = resolve; });
    let reads = 0;
    let current = true;
    let discovery: DaemonDiscovery | null = d;
    let identities = 0;
    const resolving = resolveBinding(d, LOCAL, deps({
      readDiscovery: () => { reads++; return discovery; },
      isCurrent: () => current,
      fetchDaemonInfo: async () => {
        if (++identities === 1) return { status: 200, body: okInfo };
        recheckStarted();
        return recheck;
      },
      probeToken: async () => ({ status: 401 }),
    }));
    await started;
    const before = reads;
    if (change === "selection") current = false;
    else discovery = change === "removal" ? null : { ...d, authToken: "e".repeat(64) };
    completeRecheck({ status: 200, body: okInfo });
    expect(await resolving).toEqual({ kind: "unavailable", reason: "unverified" });
    if (change !== "selection") expect(reads).toBeGreaterThan(before);
  });

  it("#767 stable success and accepted heartbeats do not add identity requests or token probes", async () => {
    let identities = 0;
    let tokens = 0;
    const stableDeps = deps({
      fetchDaemonInfo: async () => { identities++; return { status: 200, body: okInfo }; },
      probeToken: async () => { tokens++; return { status: 400 }; },
    });
    const bound = await resolveBinding(d, LOCAL, stableDeps);
    expect(bound.kind).toBe("bound");
    expect([identities, tokens]).toEqual([1, 1]);
    if (bound.kind !== "bound") throw new Error("expected bound");
    expect((await resolveBinding(d, LOCAL, stableDeps, boundIdentity(bound.binding))).kind).toBe("bound");
    expect([identities, tokens]).toEqual([2, 1]);
  });

  it("#765 the fresh read runs after the token probe: a rotation during it withdraws", async () => {
    let rotated = false;
    const probeToken = async () => { rotated = true; return { status: 400 }; };
    const readDiscovery = () => (rotated ? { ...d, authToken: "e".repeat(64) } : d);
    expect(await resolveBinding(d, LOCAL, deps({ probeToken, readDiscovery }))).toEqual({ kind: "unavailable", reason: "unverified" });
  });

  it("#766 review: an already-accepted identity skips the token probe; any change probes again", async () => {
    let probes = 0;
    const probeToken = async () => { probes++; return { status: 400 }; };
    const bound = await resolveBinding(d, LOCAL, deps({ probeToken }));
    expect(probes).toBe(1);
    if (bound.kind !== "bound") throw new Error("expected bound");
    const accepted = boundIdentity(bound.binding);
    expect((await resolveBinding(d, LOCAL, deps({ probeToken }), accepted)).kind).toBe("bound");
    expect(probes).toBe(1);
    const restarted = { ...d, pid: 8 };
    await resolveBinding(restarted, LOCAL, deps({ probeToken, readDiscovery: () => restarted, fetchDaemonInfo: async () => ({ status: 200, body: { ...okInfo, pid: 8 } }) }), accepted);
    expect(probes).toBe(2);
  });

  it("#766 review: no token is sent when the refresh lost its selection or daemon.json changed during the identity request", async () => {
    const sent: unknown[] = [];
    const probeToken = async (...a: unknown[]) => { sent.push(a); return { status: 400 }; };
    expect(await resolveBinding(d, LOCAL, deps({ probeToken, isCurrent: () => false }))).toEqual({ kind: "unavailable", reason: "unverified" });
    let reads = 0;
    // First re-read (pre-dispatch) already sees the rotation.
    const readDiscovery = () => (++reads >= 1 ? { ...d, authToken: "e".repeat(64) } : d);
    expect(await resolveBinding(d, LOCAL, deps({ probeToken, readDiscovery }))).toEqual({ kind: "unavailable", reason: "unverified" });
    expect(sent).toEqual([]);
  });
});
