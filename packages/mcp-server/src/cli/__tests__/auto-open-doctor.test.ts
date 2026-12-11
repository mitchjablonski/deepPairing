// #871 — doctor shows the auto-open setting per readable source, flags (never
// echoes) an invalid value, and shows the recorded first start.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoOpenDoctorLines } from "../auto-open-doctor.js";
import { createFileAutoOpenStateStore, decideAutoOpen, DEFAULT_AUTO_OPEN_MODE, recordAutoOpenResult } from "../../daemon/auto-open.js";
import { projectHashOf } from "../../project-root.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "dp-871-doctor-")); dirs.push(d); return d; };

describe("autoOpenDoctorLines (#871)", () => {
  it("reports each source, the default and the recorded state", () => {
    const home = tmp();
    const cwd = tmp();
    const stateDir = tmp();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: { DEEPPAIRING_AUTO_OPEN: "always" } }));
    const store = createFileAutoOpenStateStore(stateDir);
    const projectHash = projectHashOf(cwd);
    const d = decideAutoOpen({ env: { DEEPPAIRING_AUTO_OPEN: "first" }, projectHash, projectRoot: cwd, store, now: () => Date.UTC(2026, 0, 2) });
    if (d.open) recordAutoOpenResult({ store, projectHash, decision: d, ok: false, error: "no browser" });

    const [line] = autoOpenDoctorLines(cwd, { env: {}, homeDir: home, stateDir });
    expect(line!.mark).toBe("info");
    const text = line!.details.join("\n");
    expect(text).toContain("settings env, user");
    expect(text).toMatch(/settings env, user \([^)]*\): always/);
    expect(text).toMatch(/settings env, project \([^)]*\): no settings file/);
    expect(text).toContain(`doctor's own shell: not set (default ${DEFAULT_AUTO_OPEN_MODE})`);
    expect(text).toContain("1 launch attempt(s) failed (no browser); retries on the next start (2 left)");
    // The failed launch freed its machine-wide claim.
    expect(text).toContain("Last auto-open on this machine: none recorded");
  });

  it("flags an invalid value without echoing it, and notes a hard opt-out", () => {
    const cwd = tmp();
    const [line] = autoOpenDoctorLines(cwd, {
      env: { DEEPPAIRING_AUTO_OPEN: "secret-ish", DEEPPAIRING_NO_OPEN: "1" },
      homeDir: tmp(),
      stateDir: tmp(),
    });
    expect(line!.mark).toBe("warn");
    const text = [line!.text, ...line!.details].join("\n");
    expect(text).not.toContain("secret-ish");
    expect(text).toContain("INVALID value (not shown)");
    expect(text).toContain("hard opt-out");
    expect(text).toContain("no start recorded yet");
  });
});
