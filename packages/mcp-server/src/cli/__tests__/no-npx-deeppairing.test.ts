/**
 * npx invocation guard (#170, #681).
 *
 * #170: before v0.1.82 the `deeppairing` name on npm was a placeholder that
 * exited 1, so this guard banned every npx suggestion of it.
 *
 * #681: v0.1.82 published the real `deeppairing` wrapper package. The docs now
 * lead with the npx form, so this guard checks two things:
 *
 * 1. README.md and the shipped skill tell agents to run `npx -y deeppairing`.
 * 2. Shipped runtime source never suggests the bare form, without `-y` or
 *    `--no-install`. Bare npx asks "Ok to proceed?" before a first install,
 *    and an agent without a TTY hangs on that prompt.
 *
 * Needles are assembled from fragments so this file does not match itself.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__/ → cli/ → src/ → mcp-server/ → packages/ → repo root
const repoRoot = path.resolve(here, "..", "..", "..", "..", "..");

const NPX_Y = ["npx", "-y", "deeppairing"].join(" ");
// `npx -y deeppairing` and `npx --no-install deeppairing` do not contain this.
const BARE = ["npx", "deeppairing"].join(" ");

const SCAN_EXTS = new Set([".ts", ".tsx", ".mjs", ".js"]);

function isTestFile(name: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(name);
}

function walkRuntimeSource(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      walkRuntimeSource(abs, out);
    } else if (SCAN_EXTS.has(path.extname(entry.name)) && !isTestFile(entry.name)) {
      out.push(abs);
    }
  }
}

describe("npx deeppairing invocations (#170, #681)", () => {
  it.each(["README.md", path.join("skills", "deeppairing", "SKILL.md")])(
    "%s points agents at the published package with npx -y",
    (rel) => {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
      expect(text).toContain(NPX_Y);
    },
  );

  it("runtime source never suggests bare npx, which prompts and hangs agents", () => {
    const files: string[] = [];
    for (const rel of ["packages/mcp-server/src", "packages/mcp-server/web/src"]) {
      const abs = path.join(repoRoot, rel);
      if (fs.existsSync(abs)) walkRuntimeSource(abs, files);
    }
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .filter((f) => fs.readFileSync(f, "utf-8").includes(BARE))
      .map((f) => path.relative(repoRoot, f));
    expect(offenders).toEqual([]);
  });
});
