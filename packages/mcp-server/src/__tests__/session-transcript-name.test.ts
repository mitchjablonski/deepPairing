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

/** The reader's label, failing the test if it reports the file gone. */
function labelOf(reader: TranscriptNameReader): string | undefined {
  const result = reader.read();
  if (result === "gone") throw new Error("transcript reported gone");
  return result.label;
}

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
    expect(labelOf(reader)).toBe("Generated title");
    fs.appendFileSync(transcript, agentName("worker-two"));
    expect(labelOf(reader)).toBe("worker-two");
    fs.appendFileSync(transcript, customTitle("First name") + message("more") + customTitle("Renamed"));
    expect(labelOf(reader)).toBe("Renamed");
    fs.appendFileSync(transcript, aiTitle("Newer generated"));
    expect(labelOf(reader)).toBe("Renamed");
  });

  it("takes the kind from the record's type, not from a name that spells another kind", () => {
    fs.writeFileSync(transcript, aiTitle("Generated") + agentName("custom-title"));
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("custom-title");
    fs.writeFileSync(transcript, aiTitle("ai-title") + customTitle("agent-name"));
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("agent-name");
  });

  it("never takes a name from message content", () => {
    fs.writeFileSync(transcript,
      message('{"type":"custom-title","customTitle":"spoof"}') +
      line({ type: "assistant", message: { content: [{ type: "text", text: "custom-title" }] }, customTitle: "spoof" }));
    expect(labelOf(new TranscriptNameReader(transcript))).toBeUndefined();
  });

  it("sanitizes and length-limits the derived name", () => {
    fs.writeFileSync(transcript, customTitle(`‮evil\u0000 ${"x".repeat(200)}`));
    const label = labelOf(new TranscriptNameReader(transcript));
    expect(label).toMatch(/^evil x+$/);
    expect(Array.from(label!)).toHaveLength(80);
  });

  it("reads a line that was mid-write on the previous scan", () => {
    const full = customTitle("Split line");
    fs.writeFileSync(transcript, message("a") + full.slice(0, 10));
    const reader = new TranscriptNameReader(transcript);
    expect(labelOf(reader)).toBeUndefined();
    fs.appendFileSync(transcript, full.slice(10));
    expect(labelOf(reader)).toBe("Split line");
  });

  it("reads only the head and tail of a large transcript", () => {
    const filler = message("y".repeat(4000));
    const chunk = filler.repeat(400); // ~1.6 MB
    fs.writeFileSync(transcript, customTitle("Early name") + chunk + chunk + aiTitle("Late title"));
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("Early name");
    fs.writeFileSync(transcript, chunk + customTitle("Lost in the middle") + chunk + aiTitle("Late title"));
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("Late title");
  });

  it("reads the whole first window of a file just over the tail size", () => {
    const filler = message("y".repeat(4000));
    // ~1.1 MiB: larger than the tail window, smaller than head + tail.
    fs.writeFileSync(transcript, customTitle("Head only") + filler.repeat(280));
    const size = fs.statSync(transcript).size;
    expect(size).toBeGreaterThan(1024 * 1024);
    expect(size).toBeLessThan(1.25 * 1024 * 1024);
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("Head only");
  });

  it("starts over when the transcript is truncated in place", () => {
    fs.writeFileSync(transcript, customTitle("Old") + message("x"));
    const reader = new TranscriptNameReader(transcript);
    expect(labelOf(reader)).toBe("Old");
    fs.truncateSync(transcript, 0);
    fs.appendFileSync(transcript, aiTitle("New"));
    expect(labelOf(reader)).toBe("New");
  });

  it("reports a removed transcript as gone", () => {
    fs.writeFileSync(transcript, customTitle("Old"));
    const reader = new TranscriptNameReader(transcript);
    expect(labelOf(reader)).toBe("Old");
    fs.rmSync(transcript);
    expect(reader.read()).toBe("gone");
  });

  it("reports an equal-size replacement as gone (file identity, not size)", () => {
    fs.writeFileSync(transcript, customTitle("Aaaa"));
    const reader = new TranscriptNameReader(transcript);
    expect(labelOf(reader)).toBe("Aaaa");
    const replacement = transcript + ".new";
    fs.writeFileSync(replacement, customTitle("Bbbb"));
    expect(fs.statSync(replacement).size).toBe(fs.statSync(transcript).size);
    fs.renameSync(replacement, transcript);
    expect(reader.read()).toBe("gone");
    expect(labelOf(new TranscriptNameReader(transcript))).toBe("Bbbb");
  });

  it("refuses a path that is not a regular file", () => {
    const target = path.join(configDir, "elsewhere.jsonl");
    fs.writeFileSync(target, customTitle("Via link"));
    fs.symlinkSync(target, transcript);
    expect(new TranscriptNameReader(transcript).read()).toBe("gone");
  });
});

describe("watchTranscriptLabel", () => {
  /** A fake publisher: records each call and resolves or fails on demand. */
  function fakePublisher() {
    const calls: Array<string | undefined> = [];
    let failNext = 0;
    let hold: Promise<void> | undefined;
    return {
      calls,
      failTimes(n: number) { failNext = n; },
      holdUntil(p: Promise<void>) { hold = p; },
      publish: async (label: string | undefined) => {
        calls.push(label);
        if (hold) { const h = hold; hold = undefined; await h; }
        if (failNext > 0) { failNext--; throw new Error("daemon unavailable"); }
      },
    };
  }
  const start = (pub: ReturnType<typeof fakePublisher>, now?: () => number) =>
    watchTranscriptLabel({ sessionId: SID, cwd, configDir, publish: pub.publish, intervalMs: 60_000, now });

  it("publishes the first name once the transcript appears, then each rename", async () => {
    const pub = fakePublisher();
    const watch = start(pub);
    try {
      await watch.idle();
      // The first observation is always published, even "no name": a
      // predecessor wrapper may have left a derived label on the session.
      expect(pub.calls).toEqual([undefined]);
      fs.writeFileSync(transcript, message("first prompt"));
      watch.poll();
      await watch.idle();
      expect(pub.calls).toEqual([undefined]);
      fs.appendFileSync(transcript, aiTitle("Generated"));
      watch.poll(); await watch.idle();
      watch.poll(); await watch.idle();
      fs.appendFileSync(transcript, customTitle("Reviewer") + customTitle("Reviewer"));
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual([undefined, "Generated", "Reviewer"]);
    } finally {
      watch.stop();
    }
    fs.appendFileSync(transcript, customTitle("After stop"));
    watch.poll();
    await watch.idle();
    expect(pub.calls).toEqual([undefined, "Generated", "Reviewer"]);
  });

  it("retries a failed publish on the next poll until it is acknowledged", async () => {
    fs.writeFileSync(transcript, customTitle("Worker"));
    const pub = fakePublisher();
    pub.failTimes(2);
    const watch = start(pub);
    try {
      await watch.idle();
      watch.poll(); await watch.idle();
      watch.poll(); await watch.idle();
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual(["Worker", "Worker", "Worker"]);
    } finally {
      watch.stop();
    }
  });

  it("republishes a revert to the acknowledged name after a failed publish", async () => {
    fs.writeFileSync(transcript, customTitle("A"));
    const pub = fakePublisher();
    const watch = start(pub);
    try {
      await watch.idle();
      fs.appendFileSync(transcript, customTitle("B"));
      pub.failTimes(1);
      watch.poll(); await watch.idle();
      fs.appendFileSync(transcript, customTitle("A"));
      watch.poll(); await watch.idle();
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual(["A", "B", "A"]);
    } finally {
      watch.stop();
    }
  });

  it("coalesces changes made while a publish is in flight into the latest name", async () => {
    fs.writeFileSync(transcript, customTitle("One"));
    const pub = fakePublisher();
    let release!: () => void;
    pub.holdUntil(new Promise<void>((r) => { release = r; }));
    const watch = start(pub);
    try {
      fs.appendFileSync(transcript, customTitle("Two"));
      watch.poll();
      fs.appendFileSync(transcript, customTitle("Three"));
      watch.poll();
      release();
      await watch.idle();
      watch.poll(); await watch.idle();
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual(["One", "Three"]);
    } finally {
      watch.stop();
    }
  });

  it("clears the label when the transcript disappears and follows a recreated one", async () => {
    fs.writeFileSync(transcript, customTitle("First"));
    const pub = fakePublisher();
    const watch = start(pub);
    try {
      await watch.idle();
      fs.rmSync(transcript);
      watch.poll(); await watch.idle();
      fs.writeFileSync(transcript, customTitle("Again"));
      watch.poll(); await watch.idle();
      // Equal-size replacement with a different name is followed too.
      const replacement = transcript + ".new";
      fs.writeFileSync(replacement, customTitle("Other"));
      fs.renameSync(replacement, transcript);
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual(["First", undefined, "Again", "Other"]);
    } finally {
      watch.stop();
    }
  });

  it("backs off the fallback scan of other project dirs while nothing is found", async () => {
    let clock = 0;
    const pub = fakePublisher();
    const watch = start(pub, () => clock);
    const other = path.join(configDir, "projects", "-elsewhere");
    try {
      // First poll scanned (nothing). Now the transcript appears in another dir.
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, `${SID}.jsonl`), customTitle("Elsewhere"));
      clock = 59_000;
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual([undefined]); // still inside the first backoff window
      clock = 60_000;
      watch.poll(); await watch.idle();
      expect(pub.calls).toEqual([undefined, "Elsewhere"]);
    } finally {
      watch.stop();
    }
  });
});
