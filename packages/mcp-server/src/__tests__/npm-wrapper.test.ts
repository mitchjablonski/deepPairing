/**
 * #681 — the bare `deeppairing` npm package is a thin entry point that loads
 * this package's CLI. These checks pin the contract between the two
 * manifests, so a rename of the CLI entry, the `main` field or the bin cannot
 * silently break the bare-name npx route.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__/ → src/ → mcp-server/ → packages/
const packagesDir = path.resolve(here, "../../..");
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(packagesDir, rel), "utf8")) as Record<string, any>;

const server = readJson("mcp-server/package.json");
const wrapper = readJson("deeppairing/package.json");
const binSource = fs.readFileSync(path.join(packagesDir, "deeppairing", wrapper.bin.deeppairing), "utf8");

describe("#681 deeppairing npm wrapper", () => {
  it("is the publishable bare name with a single deeppairing bin", () => {
    expect(wrapper.name).toBe("deeppairing");
    expect(wrapper.private).toBeUndefined();
    expect(wrapper.publishConfig?.access).toBe("public");
    expect(Object.keys(wrapper.bin)).toEqual(["deeppairing"]);
    expect(wrapper.files).toContain("bin/");
    // CRLF accepted: a Windows checkout with core.autocrlf=true; .gitattributes
    // pins the file to LF so the packed bin is always LF.
    expect(binSource).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
  });

  it("depends on exactly the workspace server package (pinned at publish)", () => {
    expect(Object.keys(wrapper.dependencies)).toEqual([server.name]);
    expect(wrapper.dependencies[server.name]).toBe("workspace:*");
    expect(wrapper.engines.node).toBe(server.engines.node);
  });

  it("loads the same file the server package exposes as its deeppairing bin", () => {
    // The wrapper resolves `main` and joins cli/init.js beside it.
    expect(server.exports).toBeUndefined();
    const fromMain = path.posix.join(path.posix.dirname(server.main), "cli", "init.js");
    expect(path.posix.normalize(server.bin.deeppairing)).toBe(path.posix.normalize(fromMain));
    expect(binSource).toContain('require.resolve("@deeppairing/mcp-server")');
    expect(binSource).toContain('"cli", "init.js"');
    // Same process, not a child: argv, stdin, signals and exit codes pass through.
    expect(binSource).toContain("await import(pathToFileURL(cli).href)");
    expect(binSource).not.toMatch(/child_process|spawn\(/);
  });
});
