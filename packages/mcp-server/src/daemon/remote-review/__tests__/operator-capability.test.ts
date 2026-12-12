import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { projectHashOf } from "../../../project-root.js";
import { publishOperatorCapability, readOperatorCapability, removeOperatorCapability } from "../operator-capability.js";

describe.skipIf(process.platform !== "linux")("private remote operator discovery", () => {
  function withHome(run: (home: string) => void) {
    const home = fs.mkdtempSync(path.join(os.homedir(), "dp-operator-test-"));
    const mocked = vi.spyOn(os, "homedir").mockReturnValue(home);
    try {
      run(home);
    } finally {
      mocked.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("keeps generations and projects separate and refuses a loose mode or symlink", () => withHome((home) => {
    const root = path.join(home, "project");
    const first = randomBytes(12).toString("hex");
    const next = randomBytes(12).toString("hex");
    const operator = { port: 3847, secret: randomBytes(32).toString("hex") };
    const newer = { ...operator, secret: randomBytes(32).toString("hex") };
    publishOperatorCapability(root, first, operator);
    publishOperatorCapability(root, next, newer);
    const dir = path.join(home, ".deeppairing", "remote-operator");
    const file = path.join(dir, `${projectHashOf(root)}-${next}.json`);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readOperatorCapability(root, first)).toEqual(operator);
    expect(readOperatorCapability(root, next)).toEqual(newer);
    expect(readOperatorCapability(path.join(home, "other"), next)).toBeUndefined();

    removeOperatorCapability(root, first, operator.secret);
    expect(readOperatorCapability(root, first)).toBeUndefined();
    expect(readOperatorCapability(root, next)).toEqual(newer);
    fs.chmodSync(file, 0o640);
    expect(readOperatorCapability(root, next)).toBeUndefined();
    fs.chmodSync(file, 0o600);
    fs.renameSync(file, file + ".saved");
    fs.symlinkSync(file + ".saved", file);
    expect(readOperatorCapability(root, next)).toBeUndefined();
  }));

  it("refuses to create credential files under an operator directory open to other users", () => withHome((home) => {
    const dir = path.join(home, ".deeppairing", "remote-operator");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    const instance = randomBytes(12).toString("hex");
    expect(() => publishOperatorCapability(home, instance, {
      port: 3847, secret: randomBytes(32).toString("hex"),
    })).toThrow("Unsafe operator directory");
    expect(fs.readdirSync(dir)).toEqual([]);
  }));
});
