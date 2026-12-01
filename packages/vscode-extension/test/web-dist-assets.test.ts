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

const committedWeb = path.resolve(__dirname, "../../../claude-plugin/server/web");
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
    const srcCss = fs.readdirSync(path.join(committedWeb, "assets")).filter((f) => f.endsWith(".css"));
    expect(srcCss.length).toBeGreaterThan(0);
    const before = Object.fromEntries(srcCss.map((f) => [f, fs.readFileSync(path.join(committedWeb, "assets", f), "utf-8")]));
    expect(Object.values(before).some((css) => css.includes("url(/assets/"))).toBe(true);

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-765-webdist-"));
    const dest = path.join(tmp, "web-dist");
    expect(prepareWebDist(committedWeb, dest)).toBe(true);

    for (const f of srcCss) {
      const css = fs.readFileSync(path.join(dest, "assets", f), "utf-8");
      const refs = urls(css).filter((u) => !u.startsWith("data:"));
      expect(refs.length).toBeGreaterThan(0);
      for (const u of refs) {
        expect(u.startsWith("/"), `root-relative URL left in ${f}: ${u}`).toBe(false);
        expect(fs.existsSync(path.join(dest, "assets", u)), `${u} missing next to ${f}`).toBe(true);
      }
      // The daemon-served build itself is never modified.
      expect(fs.readFileSync(path.join(committedWeb, "assets", f), "utf-8")).toBe(before[f]);
    }
  });

  it("a missing build reports false", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-765-webdist-"));
    expect(prepareWebDist(path.join(tmp, "nope"), path.join(tmp, "out"))).toBe(false);
  });
});
