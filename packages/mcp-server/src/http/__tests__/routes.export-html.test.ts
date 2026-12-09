/**
 * Q5 — GET /api/export.html (the ExportMenu's "Share as page"). A separate
 * route from /api/export on purpose: different content type, a download
 * disposition, and its own option (includeCode). The markdown route must stay
 * exactly as it was.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileStore } from "../../store/file-store.js";
import { createHttpRoutes } from "../routes.js";
import { SERVER_VERSION } from "../../version.js";
import { createRoutesTestContext, destroyRoutesTestContext, type RoutesApp } from "./routes.harness.js";
import { assembleSessionHtml, readGuardrailFires, htmlExportFileName } from "../../export/html-export.js";
import { DIAGRAM_SNAPSHOT_MAX_KEY_CHARS, diagramSnapshotKey } from "@deeppairing/shared";
import { buildExportBody, collectExportDiagrams } from "../../../web/src/lib/exportDiagramSnapshots.js";

let tmpDir: string;
let store: FileStore;
let app: RoutesApp;

beforeEach(() => {
  ({ tmpDir, store, app } = createRoutesTestContext());
  store.createArtifact({
    id: "art_1",
    type: "research",
    title: "Queue audit",
    content: { summary: "The queue drains too slowly.", findings: [] },
  });
  store.forceFlush();
});

afterEach(() => {
  destroyRoutesTestContext({ tmpDir, store });
});

describe("GET /api/export.html", () => {
  it("returns a self-contained page as a download", async () => {
    const res = await app.request("/api/export.html");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    // R3 (adversarial F7) — the download name must NOT carry the session id
    // (= the exporter's local folder name), because that name travels on the
    // email attachment. A one-way hash keeps per-session uniqueness.
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="deeppairing-session-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.html"/);
    expect(res.headers.get("Content-Disposition")).not.toContain("test_session");
    const html = await res.text();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("Queue audit");
    expect(html).not.toMatch(/<script/i);
  });

  it("respects includeCode=0", async () => {
    store.createArtifact({
      id: "art_2",
      type: "code_change",
      title: "Drain faster",
      content: { filePath: "src/queue.ts", changeType: "modify", before: "", after: "const batchSize = 500;", reasoning: "Bigger batches." },
    });
    store.forceFlush();

    const withCode = await (await app.request("/api/export.html")).text();
    expect(withCode).toContain("const batchSize = 500;");

    const without = await (await app.request("/api/export.html?includeCode=0")).text();
    expect(without).not.toContain("const batchSize = 500;");
    expect(without).toContain("Code omitted from this export");
    expect(without).toContain("src/queue.ts");
  });

  it("leaves GET /api/export (markdown) unchanged", async () => {
    const res = await app.request("/api/export?format=full");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/markdown");
    expect(await res.text()).toContain("# deepPairing Session Report");
  });
});

/**
 * R3 — the route was the ONE surface with a human behind it, and the one that
 * never warned. The MCP tool has warned since F6 (the agent reads it); the CLI
 * has warned since F6 (stderr); "Share as page" in the Export menu — the button
 * a person clicks right before they attach the file to an email — said nothing.
 */
describe("R3 — GET /api/export.html warns about secrets", () => {
  function seedLeak(): void {
    store.createArtifact({
      id: "art_leak",
      type: "research",
      title: "Key audit",
      content: {
        summary: "Found it.",
        findings: [
          {
            category: "Security",
            detail: "Inlined credential.",
            significance: "high",
            evidence: [{ filePath: "src/aws.ts", snippet: 'const id = "AKIAIOSFODNN7EXAMPLE";' }],
          },
        ],
      },
    });
    store.createArtifact({
      id: "art_leak_diff",
      type: "changeset",
      title: "CI",
      content: {
        files: [
          {
            path: ".github/workflows/ci.yml",
            changeType: "modified",
            hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "add", content: "  token: ghp_abcdefghijklmnopqrstuvwxyz012345", newLine: 1 }] }],
          },
        ],
      },
    });
    store.forceFlush();
  }

  it("sets an ASCII header naming the FIELD, never the value", async () => {
    seedLeak();
    const res = await app.request("/api/export.html");
    const warning = res.headers.get("X-DeepPairing-Secret-Warning") ?? "";
    expect(warning).toContain("AWS access key id");
    expect(warning).toContain("GitHub personal access token");
    // R3 (adversarial F4) — the field prefix names the artifact + the leaf.
    expect(warning).toContain("findings[0].evidence[0].snippet");
    // R3 (adversarial F4) — the OCCURRENCE count (two distinct leaks here).
    expect(warning).toContain("2 matches found");
    expect(warning).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(warning).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz012345");
    expect(warning).toMatch(/^[\x20-\x7E]+$/);
  });

  it("exposes the header so a cross-origin fetch can read it", async () => {
    seedLeak();
    const res = await app.request("/api/export.html");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("X-DeepPairing-Secret-Warning");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Content-Disposition");
  });

  it("puts the same warning on the page itself, as a banner", async () => {
    seedLeak();
    const html = await (await app.request("/api/export.html")).text();
    expect(html).toContain('<div class="secret-banner"');
    expect(html).toContain("Check this page before you send it");
    expect(html).toContain("AWS access key id");
  });

  it("warns, never blocks — the page is still a 200 with the whole session on it", async () => {
    seedLeak();
    const res = await app.request("/api/export.html");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Inlined credential.");
    expect(html).toContain("Queue audit");
  });

  it("sets no header and renders no banner for a clean session", async () => {
    const res = await app.request("/api/export.html");
    expect(res.headers.get("X-DeepPairing-Secret-Warning")).toBeNull();
    expect(await res.text()).not.toContain('<div class="secret-banner"');
  });
});

/**
 * R3 — SURFACE PARITY. Three surfaces produce this page: the MCP tool
 * (export_session format:"html"), this route (the Export menu), and the CLI
 * (`deeppairing export --format html`). Round 13 found the CLI silently 403ing
 * against the daemon — it sent only X-Session-Id, and II2 made the daemon
 * fail-closed without X-Project-Hash — and falling back to a LOCAL page that
 * carried no gate breadcrumbs. Same session, two different documents, no error
 * anywhere.
 */
describe("R3 — surface parity", () => {
  /** Timestamps are the only legitimate difference between two renders of the
   *  same session, so normalize them and compare the rest byte for byte. */
  function normalize(html: string): string {
    return html
      .replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?Z?)?/g, "<TS>")
      .replace(/\d{4}-\d{2}-\d{2}/g, "<DAY>");
  }

  it("the route and a direct assembly agree for the same session", async () => {
    const routeHtml = await (await app.request("/api/export.html")).text();
    const direct = await assembleSessionHtml((await store.getFullState()) as any, {
      store: store as any,
      includeCode: true,
      projectRoot: tmpDir,
      version: SERVER_VERSION,
    });
    expect(normalize(direct)).toBe(normalize(routeHtml));
  });

  it("the CLI's local fallback carries the gate breadcrumbs the daemon path carries", async () => {
    // A persisted preflight trace is exactly what the store-less fallback used
    // to drop on the floor.
    store.recordPreflightTrace("art_1", {
      version: 1,
      at: new Date().toISOString(),
      artifactId: "art_1",
      toolName: "present_findings",
      decision: "admitted",
      consideredCount: 2,
      consideredConcepts: [],
      nearMisses: [{ source: "session", concept: "polling the queue" }],
    } as any);
    store.forceFlush();

    const routeHtml = await (await app.request("/api/export.html")).text();
    // The CLI fallback path, verbatim: FileStore.loadSession for the state, a
    // FileStore instance for the traces.
    const cliStore = new FileStore(tmpDir, "test_session");
    const cliHtml = await assembleSessionHtml(FileStore.loadSession(tmpDir, "test_session") as any, {
      store: cliStore as any,
      includeCode: true,
      projectRoot: tmpDir,
      version: SERVER_VERSION,
    });
    expect(routeHtml).toContain("polling the queue");
    expect(cliHtml).toContain("polling the queue");
    expect(normalize(cliHtml)).toBe(normalize(routeHtml));
  });

  it("the daemon 403s a request with no X-Project-Hash — which is what the CLI used to send", async () => {
    // The bug, pinned: the CLI's old headers ({ X-Session-Id } only) do not get
    // a page. So the fix has to be sending the hash, not hoping for the best.
    const bare = createHttpRoutes(store, tmpDir, () => {});
    const res = await bare.request("/api/export.html", { headers: { "X-Session-Id": "test_session" } });
    expect(res.status).toBe(403);
  });
});

describe("readGuardrailFires", () => {
  it("reads the hook fire log when it exists", () => {
    const dir = path.join(tmpDir, ".deeppairing");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "hooks-state.json"),
      JSON.stringify({ version: 1, fires: [{ at: "2026-08-19T10:00:00.000Z", hook: "preflight", reason: "guardrail:migrations" }] }),
    );
    expect(readGuardrailFires(tmpDir)).toEqual([
      { at: "2026-08-19T10:00:00.000Z", hook: "preflight", reason: "guardrail:migrations" },
    ]);
  });

  it("returns nothing — never a fabricated fire — when the file is missing or corrupt", () => {
    expect(readGuardrailFires(tmpDir)).toEqual([]);
    expect(readGuardrailFires(undefined)).toEqual([]);
    const dir = path.join(tmpDir, ".deeppairing");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "hooks-state.json"), "{not json");
    expect(readGuardrailFires(tmpDir)).toEqual([]);
  });

  // F3 — fires[] has a SECOND writer: the stop hook appends
  // {hook:"stop", reason:"owes debrief in <sessionId>"} and exits 0 (fail-open,
  // nothing stopped, nobody confirmed). It is not a guardrail ask and it names
  // another session, so it must never reach a page written for strangers.
  it("keeps ONLY preflight guardrail asks — a stop-hook fire is dropped at the source", () => {
    const dir = path.join(tmpDir, ".deeppairing");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "hooks-state.json"),
      JSON.stringify({
        version: 1,
        fires: [
          { at: "2026-08-19T10:00:00.000Z", hook: "stop", reason: "owes debrief in session_other_c0ffee" },
          { at: "2026-08-19T10:01:00.000Z", hook: "preflight", reason: "blocked" },
          { at: "2026-08-19T10:02:00.000Z", hook: "preflight", reason: "guardrail:" },
          { at: "2026-08-19T10:03:00.000Z", hook: "preflight", reason: "guardrail:migrations" },
        ],
      }),
    );
    const fires = readGuardrailFires(tmpDir);
    expect(fires).toEqual([
      { at: "2026-08-19T10:03:00.000Z", hook: "preflight", reason: "guardrail:migrations" },
    ]);
    expect(JSON.stringify(fires)).not.toContain("session_other_c0ffee");
  });

  // Q1 stamps `kind` on the preflight lane. An absent kind (older state, the
  // generated hook copies) is still an ask; an UNKNOWN kind must not inherit
  // the ask wording just because its reason looks familiar.
  it("accepts kind:'ask' and an absent kind, and refuses a kind it doesn't know", () => {
    const dir = path.join(tmpDir, ".deeppairing");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "hooks-state.json"),
      JSON.stringify({
        fires: [
          { at: "2026-08-19T10:00:00.000Z", hook: "preflight", kind: "ask", reason: "guardrail:secrets" },
          { at: "2026-08-19T10:01:00.000Z", hook: "preflight", reason: "guardrail:workflows" },
          { at: "2026-08-19T10:02:00.000Z", hook: "preflight", kind: "block", reason: "guardrail:migrations" },
          { at: "2026-08-19T10:03:00.000Z", hook: "preflight", kind: "deny", mode: "strict-stop", reason: "guardrail:infrastructure" },
        ],
      }),
    );
    expect(readGuardrailFires(tmpDir).map((f) => f.reason)).toEqual([
      "guardrail:secrets",
      "guardrail:workflows",
      "guardrail:infrastructure",
    ]);
    expect(readGuardrailFires(tmpDir).at(-1)?.kind).toBe("deny");
  });

  it("drops entries with no timestamp (they can't be placed honestly)", () => {
    const dir = path.join(tmpDir, ".deeppairing");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "hooks-state.json"), JSON.stringify({ fires: [{ hook: "preflight" }, "junk", null] }));
    expect(readGuardrailFires(tmpDir)).toEqual([]);
  });
});

describe("POST /api/export.html (#836 — companion diagram snapshots)", () => {
  const SOURCE = "flowchart TD\n  A[Client] --> B[Auth]";
  const SVG =
    '<svg id="dpexport1" viewBox="0 0 10 10" onload="alert(1)"><script>alert(2)</script>' +
    '<g><rect width="5" height="5"/><text x="1" y="1">Client</text></g></svg>';

  beforeEach(() => {
    store.createArtifact({
      id: "art_d",
      type: "plan",
      title: "Refresh plan",
      content: { steps: [], visuals: [{ id: "v1", kind: "diagram", title: "Flow", source: SOURCE }] },
    });
    store.forceFlush();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/export.html", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  it("inlines a matching snapshot, sanitized, above the source", async () => {
    const res = await post({ renderedDiagrams: { [diagramSnapshotKey("art_d", "v1", SOURCE)]: SVG } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename=/);
    const html = await res.text();
    const img = /<div class="visual-snapshot"><img class="visual-snapshot-img" alt="Flow" width="10" height="10" src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)">/.exec(html);
    expect(img).not.toBeNull();
    const svg = Buffer.from(img![1]!, "base64").toString("utf8");
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" id="dps1-dpexport1"')).toBe(true);
    expect(svg).toContain(">Client</text>");
    expect(svg).not.toMatch(/<script|onload/);
    expect(html).toContain("Diagram source (Mermaid)");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("onload");
  });

  it("an empty body exports the same page as GET", async () => {
    const viaPost = await (await post({})).text();
    const viaGet = await (await app.request("/api/export.html")).text();
    // generatedAt differs per call; compare everything else.
    const strip = (h: string) => h.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "T").replace(/data-generated="[^"]*"/g, "");
    expect(strip(viaPost)).toBe(strip(viaGet));
    expect(viaPost).not.toContain("visual-snapshot\"");
    expect(viaPost).toContain("mermaid.live");
    expect(viaGet).toContain("export from the companion with Share as page.");
  });

  it("includeCode:false in the body redacts and ignores snapshots", async () => {
    const html = await (await post({ includeCode: false, renderedDiagrams: { [diagramSnapshotKey("art_d", "v1", SOURCE)]: SVG } })).text();
    expect(html).not.toContain("visual-snapshot\"");
    expect(html).toContain("Diagram source omitted from this export.");
    expect(html).not.toContain("export from the companion with Share as page.");
  });

  it("a supplied snapshot that doesn't match gets the plain note, no hint", async () => {
    const html = await (await post({ renderedDiagrams: { "other-key": SVG } })).text();
    expect(html).toContain("mermaid.live");
    expect(html).not.toContain("export from the companion with Share as page.");
  });

  it("accepts a body past the 64 KiB mutation cap (snapshots are big) but refuses a malformed one", async () => {
    const big = SVG.replace("</svg>", `<desc>${"x".repeat(100 * 1024)}</desc></svg>`);
    const body = JSON.stringify({ renderedDiagrams: { [diagramSnapshotKey("art_d", "v1", SOURCE)]: big } });
    const res = await post(body, { "Content-Length": String(body.length) });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("visual-snapshot");
    expect((await post("{nope")).status).toBe(400);
    expect((await post({ renderedDiagrams: ["not", "a", "record"] })).status).toBe(400);
  });
});

describe("POST /api/export.html — a long visual id (#836 review)", () => {
  it("the companion's request for a session with an overlong-key diagram downloads, and that diagram shows its source", async () => {
    const longId = "v".repeat(DIAGRAM_SNAPSHOT_MAX_KEY_CHARS);
    const source = "flowchart TD\n  L1 --> L2";
    store.createArtifact({
      id: "art_long",
      type: "plan",
      title: "Long id plan",
      content: { steps: [], visuals: [{ id: longId, kind: "diagram", title: "Long", source }] },
    });
    store.forceFlush();
    // What the companion builds: the overlong key is skipped before rendering.
    const diagrams = collectExportDiagrams([{ id: "art_long", content: { visuals: [{ id: longId, kind: "diagram", source }] } } as never]);
    expect(diagrams).toEqual([]);
    const { body } = buildExportBody(true, {});
    const res = await app.request("/api/export.html", { method: "POST", body, headers: { "Content-Type": "application/json" } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("L1 --&gt; L2");
    expect(html).toContain("mermaid.live");
    // Sending the overlong key anyway is what used to cancel the export.
    const bad = await app.request("/api/export.html", {
      method: "POST",
      body: JSON.stringify({ renderedDiagrams: { [diagramSnapshotKey("art_long", longId, source)]: "<svg/>" } }),
      headers: { "Content-Type": "application/json" },
    });
    expect(bad.status).toBe(400);
  });
});

describe("htmlExportFileName", () => {
  // R3 (adversarial F7) — non-identifying, stable per session per day.
  it("carries no session id, is stable per session per day, and is filesystem-safe", () => {
    const a = htmlExportFileName("session_myfolder_ab12cd34", "2026-08-19T12:00:00.000Z");
    expect(a).toMatch(/^deeppairing-session-2026-08-19-[0-9a-f]{8}\.html$/);
    expect(a).not.toContain("myfolder");
    expect(a).not.toContain("session_");
    // Same session + day → same name (overwrite, not litter).
    expect(htmlExportFileName("session_myfolder_ab12cd34", "2026-08-19T23:00:00.000Z")).toBe(a);
    // Different session → different token.
    expect(htmlExportFileName("session_other_zz99", "2026-08-19T12:00:00.000Z")).not.toBe(a);
    // No path separators can survive into the name.
    expect(htmlExportFileName("a/../b", "2026-08-19T12:00:00.000Z")).toMatch(/^deeppairing-session-2026-08-19-[0-9a-f]{8}\.html$/);
  });
});
