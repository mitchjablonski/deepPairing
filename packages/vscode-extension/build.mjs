/**
 * Post-build step: copies the companion web UI build into the extension bundle.
 * Run after `tsc` and after the web UI is built.
 */
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { prepareWebDist } from "./web-dist-assets.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDist = join(__dirname, "..", "mcp-server", "dist", "web");
const extDist = join(__dirname, "web-dist");

// #765 — also makes the copied stylesheets' font URLs relative (see
// web-dist-assets.mjs); the daemon-served build is left as is.
if (prepareWebDist(webDist, extDist)) {
  console.log("Copied web UI build to extension bundle");
} else {
  console.warn("Web UI build not found at", webDist);
  console.warn("Run: cd packages/mcp-server/web && npx vite build");
}
