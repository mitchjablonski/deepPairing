import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Hono } from "hono";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { companionCsp, MERMAID_RENDERER_DOC, mermaidRendererCsp, mountStaticUi } from "../static-ui.js";
import { cors } from "hono/cors";
import { corsAllowedOrigin } from "../origin-policy.js";

/**
 * II2.2/II2.3 regression guard. Both bugs lived in the seam "what bytes does
 * the daemon serve on GET /": II2.2 shipped the injection only in the
 * SPA-fallback branch, II2.3 confirmed `GET /` (which hits the file-exists
 * branch) therefore served index.html RAW — no window.__dpProjectHash → the
 * browser deadlocked (hashless WS → 403 "disconnected" + ledger 403). No unit
 * test caught it because none asserted the served HTML. This does.
 */
const TOKEN = "tok-abc";
const HASH = "hash123";
const INJECTION = `<script>window.__deepPairingToken = "${TOKEN}"; window.__dpProjectHash = "${HASH}";</script>`;

function buildApp(dir: string): Hono {
  const app = new Hono();
  // A representative gated API route, registered BEFORE the static catch-all,
  // so we can prove the catch-all yields to /api/* instead of swallowing it.
  app.get("/api/state", (c) => c.json({ ok: true }));
  // D5 — same middleware order as daemon.ts: cors() BEFORE the static mount,
  // so these tests exercise the actual token-serving path's CORS policy.
  app.use("/*", cors({ origin: (o) => corsAllowedOrigin(o) as unknown as string }));
  mountStaticUi(app, { webDistPath: dir, authToken: TOKEN, projectHash: HASH });
  return app;
}

describe("mountStaticUi — bootstrap injection contract", () => {
  let dir: string;
  let app: Hono;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-static-"));
    fs.writeFileSync(
      path.join(dir, "index.html"),
      "<!doctype html><html><head><title>dp</title></head><body><div id=root></div></body></html>",
    );
    fs.mkdirSync(path.join(dir, "assets"));
    // Asset body deliberately CONTAINS the reader string `window.__dpProjectHash`
    // (the real bundle does too) to prove we assert on the <script> wrapper, not
    // a naive substring — assets must never be rewritten.
    fs.writeFileSync(
      path.join(dir, "assets", "app.js"),
      "const h = window.__dpProjectHash; console.log(h);",
    );
    app = buildApp(dir);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("GET / (top-level navigation) injects token + hash before </head> — the II2.3 regression", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain(INJECTION);
    expect(body).toContain(`${INJECTION}</head>`); // placed immediately before </head>
  });

  it("lets the companion's frames load the diagram renderer and nothing else", async () => {
    for (const url of ["/", "/some/deep/link"]) {
      const res = await app.request(url, { headers: { Host: "127.0.0.1:20001" } });
      expect(res.headers.get("content-security-policy")).toBe("frame-src http://127.0.0.1:20001/mermaid-renderer.html");
    }
    for (const host of ["evil; script-src *", "[::1]:20001", undefined]) expect(companionCsp(host)).toBe("frame-src 'self'");
  });

  it("GET /index.html (explicit) injects", async () => {
    const body = await (await app.request("/index.html")).text();
    expect(body).toContain(INJECTION);
  });

  it("SPA deep-link fallback (no matching file) injects", async () => {
    const res = await app.request("/artifacts/xyz");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(INJECTION);
  });

  it("assets are served byte-identical with no injection wrapper", async () => {
    const res = await app.request("/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    const body = await res.text();
    expect(body).not.toContain("<script>window.__deepPairingToken");
    expect(body).toBe(fs.readFileSync(path.join(dir, "assets", "app.js"), "utf-8"));
  });

  it("yields to /api/* routes instead of swallowing them", async () => {
    const res = await app.request("/api/state");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("is a no-op when webDistPath does not exist (dev before a web build)", async () => {
    const empty = new Hono();
    mountStaticUi(empty, { webDistPath: "/nonexistent/dp-dist", authToken: TOKEN, projectHash: HASH });
    // No static catch-all registered → unknown route 404s rather than serving.
    expect((await empty.request("/")).status).toBe(404);
  });
});

describe("mountStaticUi — IV4 injection-point cascade", () => {
  function serveRootWith(html: string): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-static-iv4-"));
    fs.writeFileSync(path.join(dir, "index.html"), html);
    const app = buildApp(dir);
    return app.request("/").then((r) => r.text()).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  }

  it("injects after <head> when there is no </head>", async () => {
    const body = await serveRootWith("<html><head><body>x</body></html>");
    expect(body).toContain(`<head>${INJECTION}`);
  });

  it("injects after <html> when there is no <head> at all (keeps a leading doctype first)", async () => {
    const body = await serveRootWith("<!doctype html><html><body>x</body></html>");
    expect(body).toContain(`<html>${INJECTION}`);
    expect(body.indexOf("<!doctype html>")).toBe(0);
  });
});

describe("D5 — the token-serving HTML route is not readable cross-origin", () => {
  let dir: string;
  let app: Hono;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-static-d5-"));
    fs.writeFileSync(
      path.join(dir, "index.html"),
      "<!doctype html><html><head><title>dp</title></head><body><div id=root></div></body></html>",
    );
    app = buildApp(dir);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("GET / with a loopback web Origin gets NO Access-Control-Allow-Origin", async () => {
    const res = await app.request("/", { headers: { Origin: "http://localhost:3000" } });
    expect(res.status).toBe(200); // served (CORS is read-blocking, not request-blocking)
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    // Sanity: the body DOES contain the token — which is exactly why the
    // response must stay opaque to cross-origin readers.
    expect(await res.text()).toContain(TOKEN);
  });

  it("the webview origin can read it (the one legitimate cross-origin consumer)", async () => {
    const res = await app.request("/", { headers: { Origin: "vscode-webview://1a2b" } });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("vscode-webview://1a2b");
  });
});

describe("#714 gap 11 — the isolated Mermaid renderer document", () => {
  let dir: string;
  let app: Hono;
  const RENDERER = "<!doctype html><html><head><title>r</title></head><body><script type=module crossorigin src=/assets/mermaid-renderer-x.js></script></body></html>";

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-static-mermaid-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><head></head><body></body></html>");
    fs.writeFileSync(path.join(dir, "mermaid-renderer.html"), RENDERER);
    fs.mkdirSync(path.join(dir, "assets"));
    fs.writeFileSync(path.join(dir, "assets", "mermaid-renderer-x.js"), "export {};");
    fs.writeFileSync(path.join(dir, "assets", "index-x.css"), "a{}");
    app = buildApp(dir);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is served raw (no token / projectHash injection) with a strict CSP header", async () => {
    const res = await app.request(MERMAID_RENDERER_DOC, { headers: { Host: "127.0.0.1:20001" } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe(RENDERER);
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain("__deepPairingToken");
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const d of ["default-src 'none'", "script-src 'self' http://127.0.0.1:20001", "img-src 'none'", "connect-src 'none'",
      "font-src 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
      expect(csp).toContain(d);
    }
    expect(csp).not.toMatch(/img-src[^;]*(data:|https?:|\*)/);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("drops a Host header that isn't a plain host:port from the CSP", () => {
    expect(mermaidRendererCsp("evil.test; script-src *")).toContain("script-src 'self';");
    expect(mermaidRendererCsp(undefined)).toContain("script-src 'self';");
    expect(mermaidRendererCsp("[::1]:20001")).toContain("script-src 'self';");
    expect(mermaidRendererCsp("127.0.0.1:20001")).toContain("script-src 'self' http://127.0.0.1:20001;");
  });

  it("the shipped renderer page carries the same CSP as its first head element", () => {
    const shipped = fs.readFileSync(path.join(__dirname, "../../../web/mermaid-renderer.html"), "utf8");
    const head = shipped.slice(shipped.indexOf("<head>") + 6).replace(/<!--[\s\S]*?-->/g, "").trimStart();
    expect(head.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    const meta = /content="([^"]+)"/.exec(head)![1]!;
    for (const d of ["default-src 'none'", "img-src 'none'", "connect-src 'none'", "font-src 'none'", "frame-src 'none'"]) {
      expect(meta).toContain(d);
    }
    expect(meta).toMatch(/script-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  });

  it("content-hashed /assets/ files are cached immutably; unhashed files and HTML are not", async () => {
    fs.writeFileSync(path.join(dir, "assets", "mermaid.core-DF0wdvge.js"), "export {};");
    fs.writeFileSync(path.join(dir, "assets", "plain.js"), "export {};");
    const hashed = await app.request("/assets/mermaid.core-DF0wdvge.js");
    expect(hashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await app.request("/assets/plain.js")).headers.get("cache-control")).toBeNull();
    expect((await app.request("/")).headers.get("cache-control")).toBe("no-cache");
    expect((await app.request(MERMAID_RENDERER_DOC)).headers.get("cache-control")).toBe("no-cache");
  });

  it("built JS chunks are CORS-readable for the opaque-origin frame; HTML and CSS are not", async () => {
    const js = await app.request("/assets/mermaid-renderer-x.js", { headers: { Origin: "null" } });
    expect(js.headers.get("access-control-allow-origin")).toBe("*");
    const css = await app.request("/assets/index-x.css", { headers: { Origin: "null" } });
    expect(css.headers.get("access-control-allow-origin")).toBeNull();
    const index = await app.request("/", { headers: { Origin: "null" } });
    expect(index.headers.get("access-control-allow-origin")).toBeNull();
    expect(await index.text()).toContain(TOKEN);
  });
});

describe("#848 — the companion credential is injected only into the served companion", () => {
  it("rides index.html beside the bearer, and nowhere when the daemon has none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-static-848-"));
    try {
      fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><head></head><body></body></html>");
      const withToken = new Hono();
      mountStaticUi(withToken, { webDistPath: dir, authToken: TOKEN, projectHash: HASH, companionToken: "comp-1" });
      const html = await (await withToken.request("/")).text();
      expect(html).toContain(
        `<script>window.__deepPairingToken = "${TOKEN}"; window.__dpProjectHash = "${HASH}"; window.__dpCompanionToken = "comp-1";</script>`,
      );
      const without = new Hono();
      mountStaticUi(without, { webDistPath: dir, authToken: TOKEN, projectHash: HASH });
      expect(await (await without.request("/")).text()).not.toContain("__dpCompanionToken");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
