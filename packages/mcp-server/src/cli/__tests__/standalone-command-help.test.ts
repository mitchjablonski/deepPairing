import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GUIDE_COMMANDS, renderStandaloneGuide } from "../standalone-guide.js";
import { standaloneCommandHelp, wantsHelp } from "../standalone-command-help.js";

const sessionSource = readFileSync(fileURLToPath(new URL("../standalone-session.ts", import.meta.url)), "utf8");
const initSource = readFileSync(fileURLToPath(new URL("../init.ts", import.meta.url)), "utf8");

describe("#819 standalone per-command --help", () => {
  it("detects --help and -h", () => {
    expect(wantsHelp(["page", "--help"])).toBe(true);
    expect(wantsHelp(["-h"])).toBe(true);
    expect(wantsHelp(["page", "--file", "x.html"])).toBe(false);
  });

  it("has usage for every command the guide teaches", () => {
    for (const command of GUIDE_COMMANDS.filter((c) => c !== "guide")) {
      const [top, sub] = command.split(" ");
      const help = standaloneCommandHelp(top!, sub ? [sub, "--help"] : ["--help"]);
      expect(help, command).toBeDefined();
      expect(help!.startsWith(`deeppairing ${command}`), command).toBe(true);
      expect(help).toContain("Full protocol: deeppairing guide");
    }
  });

  it("lists both kinds for a bare `present --help`", () => {
    const help = standaloneCommandHelp("present", ["--help"])!;
    expect(help).toContain("deeppairing present page");
    expect(help).toContain("deeppairing present options");
    expect(help).toContain('"artifactUrl"');
    expect(help).toContain("[--request-id <uuid>]");
    expect(help).toContain('[--title "Title"]');
  });

  it("only names flags the standalone parser accepts", () => {
    for (const command of GUIDE_COMMANDS.filter((c) => c !== "guide")) {
      const [top, sub] = command.split(" ");
      const help = standaloneCommandHelp(top!, sub ? [sub] : [])!;
      for (const [, flag] of help.matchAll(/--([a-z][a-z-]*)/g)) {
        if (flag === "help") continue;
        expect(sessionSource, `${command} --${flag}`).toMatch(new RegExp(`"${flag}": \\{|\\b${flag}: \\{`));
      }
    }
  });

  it("uses the real invocation and leaves non-standalone commands alone", () => {
    expect(standaloneCommandHelp("open", ["--help"], "node /opt/dp/init.js")).toMatch(/^node \/opt\/dp\/init\.js open/);
    expect(standaloneCommandHelp("init", ["--help"])).toBeUndefined();
    expect(standaloneCommandHelp("status", ["--help"])).toBeUndefined();
    // Inherited object properties are not commands (Sol, #823).
    for (const cmd of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(standaloneCommandHelp(cmd, ["--help"], "node /opt/dp/init.js"), cmd).toBeUndefined();
    }
  });

  it("is dispatched before the standalone commands in init.ts", () => {
    const help = initSource.indexOf("standaloneCommandHelp(cmd, args.slice(1)) !== undefined");
    expect(help).toBeGreaterThan(0);
    expect(help).toBeLessThan(initSource.indexOf('cmd === "open" || cmd === "resume"'));
  });
});

describe("#819 guide quick start", () => {
  const guide = renderStandaloneGuide("deeppairing");

  it("comes first, before OUTPUT, and stays small", () => {
    const start = guide.indexOf("QUICK START");
    const end = guide.indexOf("OUTPUT");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(end);
    expect(end - start).toBeLessThan(3 * 1024);
  });

  it("walks the one-command page loop in order and stays self-contained", () => {
    const quick = guide.slice(guide.indexOf("QUICK START"), guide.indexOf("OUTPUT"));
    const order = ["deeppairing present page", "deeppairing serve", "deeppairing read-page-feedback"]
      .map((c) => quick.indexOf(c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(quick).toContain("--file page.html");
    expect(quick).toContain("<!doctype html>");
    expect(quick).toContain("In the commands below, `deeppairing` means:");
    expect(quick).toContain("passing --request-id requires the returned --session-id <sessionId>");
    expect(quick).toContain("fresh companionUrl that serve prints");
    expect(quick).toContain("End review");
    expect(quick).toContain("hand the user artifactUrl for a targeted ask");
    expect(quick).toContain('"artifactUrl"');
    expect(quick).toContain("step 9");
    expect(quick).toContain("--help");
    const step3Lines = quick.slice(quick.indexOf("  3. ")).trim().split("\n");
    expect(step3Lines.length).toBeLessThanOrEqual(2);
    const step9 = guide.slice(guide.indexOf("9. WHEN THE HUMAN ENDS THE REVIEW"), guide.indexOf("THE LOOP"));
    expect(step9).toContain("present page --file");
    expect(step9).toContain("deeppairing open");
    expect(step9).toContain("deeppairing stop --session-id <sessionId>");
    expect(initSource).toContain("dp present page [--session-id ID]");
  });
});
