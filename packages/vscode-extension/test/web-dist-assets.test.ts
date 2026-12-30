/**
 * #765 — the extension's copy of the companion build references its fonts
 * relative to the stylesheet, so they load from the webview resource
 * directory; the daemon-served build is left untouched.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// Plain ESM build helper (no type declarations; tests are not type-checked).
import { prepareWebDist, relativizeCssAssetUrls } from "../web-dist-assets.mjs";

// Turbo builds the companion before running this suite. The extension's
// standalone test command can also check the shipped bundle in a clean clone.
const freshWeb = path.resolve(__dirname, "../../mcp-server/dist/web");
const builtWeb = fs.existsSync(path.join(freshWeb, "index.html"))
  ? freshWeb
  : path.resolve(__dirname, "../../../claude-plugin/server/web");
let tmp: string | null = null;
afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = null; });

const urls = (css: string) => [...css.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g)].map((m) => m[1]!);

describe("#765 webview font URLs", () => {
  it("rewrites root-relative /assets/ URLs, quoted or not, and nothing else", () => {
    expect(relativizeCssAssetUrls("a{src:url(/assets/f.woff2)} b{src:url('/assets/g.woff2')} c{src:url(\"/assets/h.woff2\")}"))
      .toBe("a{src:url(./f.woff2)} b{src:url('./g.woff2')} c{src:url(\"./h.woff2\")}");
    const untouched = "a{src:url(data:font/woff2;base64,AAAA)} b{background:url(https://x/assets/y.png)} c{src:url(./z.woff2)}";
    expect(relativizeCssAssetUrls(untouched)).toBe(untouched);
  });

  it("the real companion build: every font resolves next to its stylesheet in the extension copy; the source is unchanged", () => {
    const srcCss = fs.readdirSync(path.join(builtWeb, "assets")).filter((f) => f.endsWith(".css"));
    expect(srcCss.length).toBeGreaterThan(0);
    const before = Object.fromEntries(srcCss.map((f) => [f, fs.readFileSync(path.join(builtWeb, "assets", f), "utf-8")]));
    expect(Object.values(before).some((css) => css.includes("url(/assets/"))).toBe(true);

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-765-webdist-"));
    const dest = path.join(tmp, "web-dist");
    expect(prepareWebDist(builtWeb, dest)).toBe(true);

    let fontFaceCount = 0;
    for (const f of srcCss) {
      const css = fs.readFileSync(path.join(dest, "assets", f), "utf-8");
      const fontFaces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
      fontFaceCount += fontFaces.length;
      // Include tiny language subsets: filtering data: URLs out before this
      // assertion would silently accept fonts blocked by the webview CSP.
      for (const font of fontFaces) {
        const fontUrls = urls(font);
        expect(fontUrls.length).toBeGreaterThan(0);
        for (const u of fontUrls) expect(u.startsWith("data:"), "font was inlined despite font-src").toBe(false);
      }
      const refs = urls(css).filter((u) => !u.startsWith("data:"));
      expect(refs.length).toBeGreaterThan(0);
      for (const u of refs) {
        expect(u.startsWith("/"), `root-relative URL left in ${f}: ${u}`).toBe(false);
        expect(fs.existsSync(path.join(dest, "assets", u)), `${u} missing next to ${f}`).toBe(true);
      }
      // The daemon-served build itself is never modified.
      expect(fs.readFileSync(path.join(builtWeb, "assets", f), "utf-8")).toBe(before[f]);
    }
    expect(fontFaceCount).toBeGreaterThan(0);
  });

  it("#767 emitted runtime asset URLs follow the module in the daemon and relocated webview", () => {
    const assets = path.join(builtWeb, "assets");
    const runtimeUrls: Array<{ importer: string; dependency: string }> = [];
    for (const importer of fs.readdirSync(assets).filter((f) => f.endsWith(".js"))) {
      const js = fs.readFileSync(path.join(assets, importer), "utf-8");
      // The pinned Vite build stores preload dependencies in this JSON array.
      // renderBuiltUrl(relative:true) supplies module-relative strings; the
      // separate preload helper resolves each against the importer's URL.
      for (const m of js.matchAll(/\b__vite__mapDeps\s*=\s*[^;\n]*?\.f\s*=\s*(\[[^\]]*\])/g)) {
        const dependencies: unknown = JSON.parse(m[1]!);
        expect(Array.isArray(dependencies)).toBe(true);
        for (const dependency of dependencies as unknown[]) {
          expect(typeof dependency).toBe("string");
          runtimeUrls.push({ importer, dependency: dependency as string });
        }
      }
    }
    expect(runtimeUrls.length, "no module-relative preload dependencies emitted").toBeGreaterThan(0);
    for (const { importer, dependency } of runtimeUrls) {
      expect(dependency.startsWith("./"), `${dependency} is not relative to its emitting module`).toBe(true);
      for (const base of ["http://localhost:29301/assets/", "https://resource.vscode-cdn.net/extension/web-dist/assets/"]) {
        const resolved = new URL(dependency, `${base}${importer}`);
        expect(resolved.href.startsWith(base), `${dependency} escaped the module's resource directory`).toBe(true);
        expect(fs.existsSync(path.join(assets, decodeURIComponent(resolved.href.slice(base.length))))).toBe(true);
      }
    }

    // HTML stays root-based for daemon SPA fallback paths, and the isolated
    // renderer remains its own root document. APIs are constructed at runtime.
    for (const doc of ["index.html", "mermaid-renderer.html"]) {
      const html = fs.readFileSync(path.join(builtWeb, doc), "utf-8");
      const scripts = [...html.matchAll(/<script[^>]+src="(\/assets\/[^"?#]+)"/g)];
      expect(scripts.length, `${doc} lost its daemon-root entry script`).toBeGreaterThan(0);
      for (const script of scripts) expect(fs.existsSync(path.join(builtWeb, script[1]!))).toBe(true);
    }
  });

  it("a missing build reports false", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-765-webdist-"));
    expect(prepareWebDist(path.join(tmp, "nope"), path.join(tmp, "out"))).toBe(false);
  });
});
