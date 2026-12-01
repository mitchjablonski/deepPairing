/**
 * #765 — prepare the companion build for the extension's webview.
 *
 * Vite builds the companion with `base: "/"`, so its stylesheet references
 * fonts root-relatively: `url(/assets/jetbrains-mono-….woff2)`. That is right
 * for the daemon-served companion (served at the origin root) but wrong in the
 * webview, where the document lives under a `vscode-webview:` resource URI:
 * `/assets/…` resolves to the webview origin's root and 401s, so JetBrains
 * Mono and Inter fall back to system fonts.
 *
 * `getHtml` already rewrites the HTML's own asset paths at runtime, but can't
 * reach inside the CSS file. So the extension's COPY of the build is fixed
 * here, once, at package time: `url(/assets/x)` becomes `url(./x)`. CSS
 * resolves relative URLs against the stylesheet's own URL (it sits in
 * `assets/`), which is the webview resource directory the CSP's
 * `font-src ${cspSource}` already allows. The daemon-served build in
 * `packages/mcp-server/dist/web` is never touched, and the CSP is unchanged.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

/** Rewrite root-relative `/assets/` URLs in a stylesheet that itself lives in
 *  `assets/` to stylesheet-relative ones. Quoted and unquoted forms. */
export function relativizeCssAssetUrls(css) {
  return css.replace(/url\(\s*(["']?)\/assets\//g, "url($1./");
}

/** Copy the companion build into the extension and fix its stylesheets.
 *  Returns false when the build is missing. */
export function prepareWebDist(webDist, extDist) {
  if (!existsSync(webDist)) return false;
  mkdirSync(extDist, { recursive: true });
  cpSync(webDist, extDist, { recursive: true });
  const assets = join(extDist, "assets");
  if (existsSync(assets)) {
    for (const name of readdirSync(assets)) {
      if (!name.endsWith(".css")) continue;
      const file = join(assets, name);
      writeFileSync(file, relativizeCssAssetUrls(readFileSync(file, "utf-8")));
    }
  }
  return true;
}
