/**
 * #857 — a session label derived from the Claude Code session name. Fixture
 * transcripts below are synthetic: they reproduce only the line SHAPES Claude
 * Code writes (`custom-title` / `agent-name` / `ai-title` metadata entries
 * among ordinary message lines).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeConfigDir,
  claudeProjectSlug,
  locateTranscript,
  TranscriptNameReader,
  watchTranscriptLabel,
} from "../session-transcript-name.js";
import { normalizeSessionLabel } from "../session-id.js";

const SID = "0b7e2a5c-1111-4222-8333-944445555666";
const line = (o: object) => JSON.stringify(o) + "\n";
const message = (text: string) => line({ type: "user", sessionId: SID, message: { role: "user", content: text } });
const customTitle = (t: string) => line({ type: "custom-title", customTitle: t, sessionId: SID });
const agentName = (t: string) => line({ type: "agent-name", agentName: t, sessionId: SID });
const aiTitle = (t: string) => line({ type: "ai-title", aiTitle: t, sessionId: SID });

let configDir: string;
let cwd: string;
let transcript: string;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp857-config-"));
  cwd = "/work/space/my-project";
  const dir = path.join(configDir, "projects", claudeProjectSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  transcript = path.join(dir, `${SID}.jsonl`);
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("normalizeSessionLabel hardening", () => {
  it("strips bidi controls, zero-width and control characters", () => {
    expect(normalizeSessionLabel("a‮b⁦c​d\u0007e\u009Bf")).toBe("abcd e f");
    expect(normalizeSessionLabel("tab\there\r\nnext")).toBe("tab here next");
    expect(normalizeSessionLabel("‮‏")).toBeUndefined();
  });
});

describe("locateTranscript", () => {
  it("finds the cwd's project transcript, then scans other project dirs", () => {
    expect(locateTranscript({ configDir, cwd, sessionId: SID })).toBeUndefined();
    const other = path.join(configDir, "projects", "-elsewhere");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, `${SID}.jsonl`), "");
    expect(locateTranscript({ configDir, cwd, sessionId: SID })).toBe(path.join(other, `${SID}.jsonl`));
    fs.writeFileSync(transcript, "");
    expect(locateTranscript({ configDir, cwd, sessionId: SID })).toBe(transcript);
  });

  it("refuses session ids that could escape the projects directory", () => {
    fs.writeFileSync(path.join(configDir, "projects", "x.jsonl"), "");
    for (const bad of ["../x", "a/b", "", ".."]) {
      expect(locateTranscript({ configDir, cwd, sessionId: bad })).toBeUndefined();
    }
  });

  it("honours CLAUDE_CONFIG_DIR", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/u")).toBe("/cfg");
    expect(claudeConfigDir({}, "/home/u")).toBe(path.join("/home/u", ".claude"));
  });
});

describe("TranscriptNameReader", () => {
  it("prefers a chosen name over the generated title, and the latest entry wins", () => {
    fs.writeFileSync(transcript, message("hello") + aiTitle("Generated title"));
    const reader = new TranscriptNameReader(transcript);
    expect(reader.read()).toBe("Generated title");
    fs.appendFileSync(transcript, agentName("worker-two"));
    expect(reader.read()).toBe("worker-two");
    fs.appendFileSync(transcript, customTitle("First name") + message("more") + customTitle("Renamed"));
    expect(reader.read()).toBe("Renamed");
    fs.appendFileSync(transcript, aiTitle("Newer generated"));
    expect(reader.read()).toBe("Renamed");
  });

  it("never takes a name from message content", () => {
    fs.writeFileSync(transcript,
      message('{"type":"custom-title","customTitle":"spoof"}') +
      line({ type: "assistant", message: { content: [{ type: "text", text: "custom-title" }] }, customTitle: "spoof" }));
    expect(new TranscriptNameReader(transcript).read()).toBeUndefined();
  });

  it("sanitizes and length-limits the derived name", () => {
    fs.writeFileSync(transcript, customTitle(`‮evil\u0000 ${"x".repeat(200)}`));
    const label = new TranscriptNameReader(transcript).read();
    expect(label).toMatch(/^evil x+$/);
    expect(Array.from(label!)).toHaveLength(80);
  });

  it("reads a line that was mid-write on the previous scan", () => {
    const full = customTitle("Split line");
    fs.writeFileSync(transcript, message("a") + full.slice(0, 10));
    const reader = new TranscriptNameReader(transcript);
    expect(reader.read()).toBeUndefined();
    fs.appendFileSync(transcript, full.slice(10));
    expect(reader.read()).toBe("Split line");
  });

  it("reads only the head and tail of a large transcript", () => {
    const filler = message("y".repeat(4000));
    const chunk = filler.repeat(400); // ~1.6 MB
    fs.writeFileSync(transcript, customTitle("Early name") + chunk + chunk + aiTitle("Late title"));
    expect(new TranscriptNameReader(transcript).read()).toBe("Early name");
    fs.writeFileSync(transcript, chunk + customTitle("Lost in the middle") + chunk + aiTitle("Late title"));
    expect(new TranscriptNameReader(transcript).read()).toBe("Late title");
  });

  it("starts over when the transcript is truncated", () => {
    fs.writeFileSync(transcript, customTitle("Old") + message("x"));
    const reader = new TranscriptNameReader(transcript);
    expect(reader.read()).toBe("Old");
    fs.writeFileSync(transcript, aiTitle("New"));
    expect(reader.read()).toBe("New");
  });
});

describe("watchTranscriptLabel", () => {
  it("reports the first name once the transcript appears, then each rename", () => {
    const seen: Array<string | undefined> = [];
    const watch = watchTranscriptLabel({ sessionId: SID, cwd, configDir, onLabel: (l) => seen.push(l), intervalMs: 60_000 });
    try {
      expect(seen).toEqual([]);
      fs.writeFileSync(transcript, message("first prompt"));
      watch.poll();
      expect(seen).toEqual([]);
      fs.appendFileSync(transcript, aiTitle("Generated"));
      watch.poll();
      watch.poll();
      fs.appendFileSync(transcript, customTitle("Reviewer") + customTitle("Reviewer"));
      watch.poll();
      expect(seen).toEqual(["Generated", "Reviewer"]);
    } finally {
      watch.stop();
    }
    fs.appendFileSync(transcript, customTitle("After stop"));
    watch.poll();
    expect(seen).toEqual(["Generated", "Reviewer"]);
  });
});
