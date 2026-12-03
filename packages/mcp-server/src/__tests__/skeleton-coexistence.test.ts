import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { skeletonCoexistenceNote } from "../skeleton-coexistence.js";

let root: string;
const stateFile = () => path.join(root, ".skeleton", "state.json");
function writeState(value: unknown) {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(value));
}
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-skel-coexist-"))); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe("skeleton-skills coexistence advisory", () => {
  it("keeps a fill active between steps and never echoes untrusted fields or writes state", () => {
    writeState({ phase: "fill", activeStep: null, title: "UNTRUSTED_TITLE", files: ["UNTRUSTED_PATH"] });
    const before = fs.readFileSync(stateFile(), "utf8");
    const note = skeletonCoexistenceNote(root);
    expect(note).toContain("existing fill remains applicable");
    expect(note).toContain("skeleton-skills reshape");
    expect(note).toContain("honor both sets of edit constraints and follow each approval workflow");
    expect(note).not.toContain("UNTRUSTED");
    expect(fs.readFileSync(stateFile(), "utf8")).toBe(before);
  });

  it.each(["scaffold", "done"])("inherits an enclosing fill even through nested %s state", (phase) => {
    writeState({ phase: "fill", activeStep: null });
    const nested = path.join(root, "nested");
    fs.mkdirSync(path.join(nested, ".skeleton"), { recursive: true });
    fs.writeFileSync(path.join(nested, ".skeleton", "state.json"), JSON.stringify({ phase }));
    expect(skeletonCoexistenceNote(nested)).toContain("existing fill remains applicable");
  });

  it.each([undefined, "scaffold", "done"])("is quiet without an applicable fill (%s)", (phase) => {
    if (phase) writeState({ phase });
    expect(skeletonCoexistenceNote(root)).toBe("");
  });

  it("finds the actual ancestor fill through a linked workspace parent", () => {
    const parent = path.join(root, "parent");
    const workspace = path.join(parent, "workspace");
    const alias = path.join(root, "alias");
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(parent, alias, "junction");
    const linkedWorkspace = path.join(alias, "workspace");

    expect(skeletonCoexistenceNote(linkedWorkspace)).toBe("");
    fs.mkdirSync(path.join(parent, ".skeleton"));
    fs.writeFileSync(path.join(parent, ".skeleton", "state.json"), JSON.stringify({ phase: "fill", activeStep: null }));
    expect(skeletonCoexistenceNote(linkedWorkspace)).toBe(skeletonCoexistenceNote(workspace));
    expect(skeletonCoexistenceNote(linkedWorkspace)).toContain("existing fill remains applicable");
  });

  it.each(["{broken", "[]", '{"phase":"unexpected"}', "x".repeat(65537)])("reports indeterminate malformed or oversized state without echoing it", (raw) => {
    writeState({ phase: "done" });
    fs.writeFileSync(stateFile(), raw);
    expect(skeletonCoexistenceNote(root)).toContain("unable to determine");
    expect(skeletonCoexistenceNote(root)).not.toContain(raw);
  });

  it("reports unreadable state without throwing or exposing the error", () => {
    writeState({ phase: "fill" });
    const open = fs.openSync.bind(fs);
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      if (String(file) === stateFile()) throw new Error("PRIVATE_ERROR");
      return open(file, flags, mode);
    });
    const note = skeletonCoexistenceNote(root);
    expect(note).toContain("unable to determine");
    expect(note).not.toContain("PRIVATE_ERROR");
  });

  it("does not follow a linked skeleton directory outside the workspace", () => {
    const outside = path.join(root, "outside");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(outside);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(outside, "state.json"), JSON.stringify({ phase: "fill" }));
    fs.symlinkSync(outside, path.join(workspace, ".skeleton"), "junction");
    const note = skeletonCoexistenceNote(workspace);
    expect(note).toContain("unable to determine");
    expect(note).not.toContain("existing fill remains applicable");
  });
});
