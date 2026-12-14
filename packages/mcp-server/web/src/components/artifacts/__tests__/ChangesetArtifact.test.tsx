import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, within, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Artifact, Comment } from "@deeppairing/shared";
import { ChangesetArtifact } from "../ChangesetArtifact";
import { useArtifactStore } from "../../../stores/artifact";
import { useOverlayStore } from "../../../stores/overlay";
import { useReplayStore } from "../../../stores/replay";
import { useConnectionStore } from "../../../stores/connection";

/** A 3-file changeset (middleware.ts, session.ts, session.test.ts). */
function changeset(overrides: Partial<Artifact["content"]> = {}, artifactOverrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art_cs",
    sessionId: "s1",
    type: "changeset",
    version: 1,
    parentId: null,
    title: "Move TTL refresh into middleware",
    status: "draft",
    content: {
      summary: "Centralize the sliding-window refresh",
      risks: ["touches auth"],
      files: [
        {
          path: "auth/middleware.ts",
          changeType: "modified",
          stats: { additions: 2, deletions: 1 },
          hunks: [{
            header: "@@ -24,3 +24,4 @@",
            lines: [
              { kind: "ctx", content: "const sid = readSessionCookie(req);", oldLine: 25, newLine: 25 },
              { kind: "del", content: "const s = await store.get(sid);", oldLine: 26 },
              { kind: "add", content: "const s = await store.getAndTouch(sid);", newLine: 26 },
              { kind: "add", content: "if (!s || s.expiresAt < Date.now()) return res.status(401).end();", newLine: 27 },
            ],
          }],
        },
        {
          path: "auth/session.ts",
          changeType: "modified",
          hunks: [{ lines: [{ kind: "add", content: "expiresAt: number;", newLine: 12 }] }],
        },
        {
          path: "auth/session.test.ts",
          changeType: "added",
          hunks: [{ lines: [{ kind: "add", content: "test('touch refreshes', () => {});", newLine: 1 }] }],
        },
      ],
      reviewState: { "auth/middleware.ts": "reviewed" },
      ...overrides,
    },
    agentReasoning: null,
    createdAt: "2026-04-17T10:00:00.000Z",
    updatedAt: "2026-04-17T10:00:00.000Z",
    ...artifactOverrides,
  };
}

function comment(over: Partial<Comment> & { target: Comment["target"] }): Comment {
  return {
    id: "cmt_x",
    sessionId: "s1",
    parentCommentId: null,
    author: "human",
    content: "c",
    acknowledged: false,
    createdAt: "2026-04-17T10:01:00.000Z",
    ...over,
  } as Comment;
}

function seed(artifact: Artifact, comments: Comment[] = [], extraArtifacts: Artifact[] = []) {
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(artifact);
  for (const a of extraArtifacts) useArtifactStore.getState().addArtifact(a);
  for (const c of comments) useArtifactStore.getState().addComment(c);
  // Focus the changeset so its keyboard map is live.
  useArtifactStore.setState({ selectedArtifactId: artifact.id });
}

/** Subscribe to the store so optimistic content updates re-render (mirrors
 *  ArtifactPanel passing the live store artifact). */
function Harness({ id }: { id: string }) {
  const art = useArtifactStore((s) => s.artifacts.find((a) => a.id === id));
  return art ? <ChangesetArtifact artifact={art} /> : null;
}

beforeEach(() => {
  useConnectionStore.setState({ sessionId: "s1", activeSessions: [] });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useArtifactStore.getState().reset();
  useOverlayStore.setState({ count: 0 });
  useReplayStore.setState({ active: false });
  useConnectionStore.setState({ sessionId: null, activeSessions: [] });
});

describe("ChangesetArtifact — per-file disposition (#175)", () => {
  it("rail shows a disposition chip per file (✓ ok / ↻ changes / the pending dash)", () => {
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "needs_changes" } });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(within(screen.getByTitle("modified auth/middleware.ts")).getByText("✓ ok")).toBeInTheDocument();
    expect(within(screen.getByTitle("modified auth/session.ts")).getByText("↻ changes")).toBeInTheDocument();
    // R2 — the pending chip lost the word "— review": it is the DEFAULT state
    // of every row, so it printed 58px of non-information on every file while
    // the 240px rail's label was fighting for space. The state is still stated
    // — tooltip for sighted users, sr-only noun for screen readers — just not
    // in the pixels the filename needs.
    const pending = within(screen.getByTitle("added auth/session.test.ts")).getByTitle("Not reviewed yet");
    expect(pending).toBeInTheDocument();
    expect(pending.textContent).not.toContain("review ");
    expect(within(pending).getByText("not reviewed yet")).toHaveClass("sr-only");
  });

  it("'Looks right' POSTs the reviewed disposition", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByTestId("looks-right"));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/artifacts/art_cs/changeset-review"),
        expect.objectContaining({ method: "POST", body: expect.stringContaining('"state":"reviewed"') }),
      ),
    );
  });

  it("'Needs changes' POSTs needs_changes and reveals the reason box", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<Harness id="art_cs" />);
    await userEvent.click(screen.getByTestId("needs-changes"));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/artifacts/art_cs/changeset-review"),
        expect.objectContaining({ method: "POST", body: expect.stringContaining('"state":"needs_changes"') }),
      ),
    );
    expect(await screen.findByTestId("needs-box")).toBeInTheDocument();
  });
});

describe("ChangesetArtifact — derived whole-changeset action (#175)", () => {
  it("all files look right → Approve changeset", () => {
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" } });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByTestId("approve-changeset")).toBeInTheDocument();
    expect(screen.queryByTestId("send-back")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approve-all")).not.toBeInTheDocument();
  });

  it("any file flagged → Send back N (no Approve)", () => {
    const art = changeset({ reviewState: { "auth/middleware.ts": "needs_changes", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" } });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    const sendBack = screen.getByTestId("send-back");
    expect(sendBack).toHaveTextContent("Send back 1 file");
    expect(screen.queryByTestId("approve-changeset")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approve-all")).not.toBeInTheDocument();
  });

  it("fresh / partial with nothing flagged → the Approve all N files fast path", () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByTestId("approve-all")).toHaveTextContent("Approve all 3 files");
    expect(screen.queryByTestId("approve-changeset")).not.toBeInTheDocument();
    expect(screen.queryByTestId("send-back")).not.toBeInTheDocument();
  });
});

describe("ChangesetArtifact — send-back wire shape (#175 / #187 hazard)", () => {
  it("Send back calls updateArtifactStatus('revised', <files+reasons>) — an exact string, never an event", async () => {
    const art = changeset({
      reviewState: { "auth/middleware.ts": "needs_changes", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" },
      reviewReasons: { "auth/middleware.ts": "keep the login TTL bump" },
    });
    seed(art);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);

    await userEvent.click(screen.getByTestId("send-back"));
    await waitFor(() => expect(updateStatus).toHaveBeenCalledTimes(1));
    const [id, status, feedback, concept] = updateStatus.mock.calls[0]!;
    expect(id).toBe("art_cs");
    expect(status).toBe("revised");
    expect(typeof feedback).toBe("string");
    expect(feedback).toContain("auth/middleware.ts");
    expect(feedback).toContain("keep the login TTL bump");
    // The accepted files never travel in the send-back.
    expect(feedback).not.toContain("auth/session.test.ts");
    expect(concept).toBeUndefined();
  });
});

describe("ChangesetArtifact — approve-all fast path + confirm-countdown (#175)", () => {
  it("reaching all-look-right ARMS the confirm-countdown (never a silent commit)", async () => {
    // One file left pending; marking it flips to all-look-right.
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "reviewed" } });
    seed(art);
    render(<Harness id="art_cs" />);
    // session.test.ts is the pending one — select it, then mark it look-right.
    await userEvent.click(screen.getByTitle("added auth/session.test.ts"));
    await userEvent.click(screen.getByTestId("looks-right"));
    expect(await screen.findByTestId("approve-countdown")).toBeInTheDocument();
    // #430 PR 5 — THE shared approve countdown: same wording and Hold control
    // as the single-artifact footer (ArtifactStatusActions.test pins the other).
    expect(screen.getByTestId("approve-countdown")).toHaveTextContent(/^Will auto-approve in \ds · press to comment · Esc to holdHold$/);
  });

  it("the countdown auto-commits approve at zero, then advances to the next pending artifact", async () => {
    vi.useFakeTimers();
    const other = { ...changeset({}, { id: "art_next", type: "research", title: "Later" }) } as Artifact;
    (other as any).content = { summary: "s", findings: [] };
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" } });
    seed(art, [], [other]);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    const openArtifact = vi.fn();
    useArtifactStore.setState({ updateArtifactStatus: updateStatus, openArtifact });
    render(<ChangesetArtifact artifact={art} />);

    // Explicit approve arms the countdown (all look right on mount → no auto-arm).
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    expect(screen.getByTestId("approve-countdown")).toBeInTheDocument();
    // Advance past the 3s window → auto-commit (async act flushes runWhole's await).
    await act(async () => { vi.advanceTimersByTime(3000); await Promise.resolve(); });
    expect(updateStatus).toHaveBeenCalledWith("art_cs", "approved", undefined, undefined);
    // Auto-advance to the next pending draft (AFTER the verdict posts).
    expect(openArtifact).toHaveBeenCalledWith("art_next");
  });

  it("after approval posts, advances to a newer decision before an older finding in a shuffled queue", async () => {
    vi.useFakeTimers();
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" } }, {
      createdAt: "2026-04-17T09:00:00.000Z",
    });
    const finding = changeset({ summary: "s", findings: [] }, {
      id: "finding", type: "research", createdAt: "2026-04-17T10:00:00.000Z",
    });
    const decision = changeset({ context: "Choose a store", options: [] }, {
      id: "decision", type: "decision", createdAt: "2026-04-17T11:00:00.000Z",
    });
    const done = changeset({}, { id: "done", status: "approved" });
    seed(art);
    // Neither arrival order nor a global oldest-first sort should win. The
    // current changeset is still a draft until the mocked verdict completes.
    useArtifactStore.setState({ artifacts: [done, finding, art, decision] });
    const prior = useArtifactStore.getState();
    let finishVerdict!: () => void;
    const updateStatus = vi.fn(() => new Promise<void>((resolve) => { finishVerdict = resolve; }));
    const openArtifact = vi.fn();
    useArtifactStore.setState({ updateArtifactStatus: updateStatus, openArtifact });
    try {
      render(<ChangesetArtifact artifact={art} />);
      act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(updateStatus).toHaveBeenCalledWith("art_cs", "approved", undefined, undefined);
      expect(openArtifact).not.toHaveBeenCalled();
      await act(async () => { finishVerdict(); });
      expect(openArtifact).toHaveBeenCalledExactlyOnceWith("decision");
    } finally {
      useArtifactStore.setState({ updateArtifactStatus: prior.updateArtifactStatus, openArtifact: prior.openArtifact });
    }
  });

  it("Hold cancels the armed countdown without committing", () => {
    vi.useFakeTimers();
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" } });
    seed(art);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    act(() => { fireEvent.click(screen.getByTestId("hold-approve")); });
    expect(screen.queryByTestId("approve-countdown")).not.toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(updateStatus).not.toHaveBeenCalled();
  });
});

describe("ChangesetArtifact — keyboard, scoped to focus (#175 / #187 hazard)", () => {
  it("'a' marks the active file reviewed (exact 'reviewed') and auto-advances to the next file", () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    const setReview = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview });
    render(<ChangesetArtifact artifact={art} />);
    // File 0 (middleware) is active — its diff line shows.
    expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    // Exact dispatched value — path + the STRING "reviewed", never an event.
    expect(setReview).toHaveBeenCalledWith("art_cs", "auth/middleware.ts", "reviewed");
    // Auto-advanced to file 1 (session.ts).
    expect(screen.getByText(/expiresAt: number;/)).toBeInTheDocument();
  });

  it("'j' / 'k' move between files without touching disposition", () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    act(() => { fireEvent.keyDown(document.body, { key: "j" }); });
    expect(screen.getByText(/expiresAt: number;/)).toBeInTheDocument();
    act(() => { fireEvent.keyDown(document.body, { key: "k" }); });
    expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
  });

  it("'Enter' fires the derived action (send-back when a file is flagged)", async () => {
    const art = changeset({
      reviewState: { "auth/middleware.ts": "needs_changes", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" },
      reviewReasons: { "auth/middleware.ts": "fix it" },
    });
    seed(art);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    await waitFor(() => expect(updateStatus).toHaveBeenCalledWith("art_cs", "revised", expect.stringContaining("auth/middleware.ts"), undefined));
  });

  it("#642 item 1 — Enter / Shift+Enter on a focused BUTTON or link is that control's activation, never a changeset approve", () => {
    const art = changeset({ reviewState: {} });
    seed(art); // selected changeset, nothing marked yet
    const setReview = vi.fn().mockResolvedValue(undefined);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview, updateArtifactStatus: updateStatus });
    render(
      <>
        {/* e.g. the banner chip / Next-up "Open" that just opened this changeset */}
        <button type="button">Open</button>
        <a href="#elsewhere">Sidebar row</a>
        <ChangesetArtifact artifact={art} />
      </>,
    );
    const open = screen.getByRole("button", { name: "Open" });
    open.focus();
    act(() => { fireEvent.keyDown(open, { key: "Enter" }); });
    act(() => { fireEvent.keyDown(open, { key: "Enter", shiftKey: true }); });
    const link = screen.getByRole("link", { name: "Sidebar row" });
    link.focus();
    act(() => { fireEvent.keyDown(link, { key: "Enter" }); });
    // Pre-fix: the derived action ran approveAll, marking every file reviewed.
    expect(setReview).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    // From a non-control target ⇧⏎ (the explicit approve-all) still acts.
    act(() => { fireEvent.keyDown(document.body, { key: "Enter", shiftKey: true }); });
    expect(setReview).toHaveBeenCalled();
  });

  it("#642 item 1 (Mitch) — a bare ⏎ on an UNTOUCHED changeset does nothing; the hint offers ⇧⏎ approve all", () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    const setReview = vi.fn().mockResolvedValue(undefined);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview, updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByText("approve all")).toBeInTheDocument();
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    expect(setReview).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it("#656 item 3 (Mitch) — with some files marked, ⏎ jumps to the next UNREVIEWED file and marks nothing", () => {
    const art = changeset({ reviewState: { "auth/middleware.ts": "reviewed" } });
    seed(art);
    const setReview = vi.fn().mockResolvedValue(undefined);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview, updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByText(/next unreviewed/)).toBeInTheDocument();
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    // Moved to file 1 (session.ts) — its diff is shown — and nothing was written.
    expect(screen.getByText(/expiresAt: number;/)).toBeInTheDocument();
    expect(setReview).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    // ⇧⏎ is still the explicit approve-all.
    act(() => { fireEvent.keyDown(document.body, { key: "Enter", shiftKey: true }); });
    expect(setReview).toHaveBeenCalledWith("art_cs", "auth/session.ts", "reviewed");
  });

  it("#656 item 3 — ⏎ wraps to an earlier unreviewed file, and skips flagged ones", () => {
    const art = changeset({ reviewState: { "auth/session.ts": "needs_changes", "auth/session.test.ts": "reviewed" }, reviewReasons: { "auth/session.ts": "fix" } });
    seed(art);
    const setReview = vi.fn().mockResolvedValue(undefined);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview, updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    act(() => { fireEvent.keyDown(document.body, { key: "j" }); });
    act(() => { fireEvent.keyDown(document.body, { key: "j" }); }); // now on file 2 (session.test.ts)
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    // The only unreviewed file is 0 (middleware.ts): wrapped back to it; no send-back fired.
    expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
    expect(updateStatus).not.toHaveBeenCalled();
    expect(setReview).not.toHaveBeenCalled();
  });

  it("the keys are DEAD when the changeset is not the focused artifact", () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    useArtifactStore.setState({ selectedArtifactId: "some-other-artifact" });
    const setReview = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview });
    render(<ChangesetArtifact artifact={art} />);
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    expect(setReview).not.toHaveBeenCalled();
  });

  it("the keys are DEAD while ANY overlay is open (e.g. the ? cheat-sheet) — no write behind the modal", () => {
    const art = changeset({
      reviewState: { "auth/middleware.ts": "needs_changes", "auth/session.ts": "reviewed", "auth/session.test.ts": "reviewed" },
      reviewReasons: { "auth/middleware.ts": "fix it" },
    });
    seed(art); // focused changeset
    const setReview = vi.fn().mockResolvedValue(undefined);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview, updateArtifactStatus: updateStatus });
    render(<ChangesetArtifact artifact={art} />);
    // An overlay is present over the focused draft changeset.
    act(() => { useOverlayStore.setState({ count: 1 }); });
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    // Neither the disposition nor the send-back fired behind the modal.
    expect(setReview).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    // With the overlay closed, the same keys act again.
    act(() => { useOverlayStore.setState({ count: 0 }); });
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    expect(setReview).toHaveBeenCalled();
  });
});

describe("ChangesetArtifact — Review all toggle (#175)", () => {
  it("stacks every file's diff in one scroll", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    // File-by-file: only the active file's diff is mounted.
    expect(screen.queryByText(/touch refreshes/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Review all/ }));
    // All three files' diffs are now present.
    expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
    expect(screen.getByText(/expiresAt: number;/)).toBeInTheDocument();
    expect(screen.getByText(/touch refreshes/)).toBeInTheDocument();
  });
});

describe("ChangesetArtifact — W1 (#312) sticky per-file header", () => {
  // The verdict buttons ("✓ Looks right / ↻ Needs changes") live in each
  // file's HEADER above the diff. On a long file that header scrolled out of
  // reach; W1 pins it (position: sticky). jsdom can't measure the pixel
  // pinning, so we assert the class contract + that the buttons still work.
  it("carries sticky positioning on every file header in review-all mode", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    const { container } = render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByRole("button", { name: /Review all/ }));

    const headers = container.querySelectorAll("[data-changeset-file] > .sticky");
    // One pinned header per file (the 3-file seeded changeset).
    expect(headers.length).toBe(3);
    headers.forEach((h) => {
      // Pins to the scroll pane top, above diff content, opaque so lines
      // don't bleed through when stuck.
      expect(h.className).toMatch(/\btop-0\b/);
      expect(h.className).toMatch(/\bz-20\b/);
      expect(h.className).toMatch(/bg-surface-primary/);
    });
    // The file card must NOT clip the sticky header (overflow-hidden would
    // trap it) — the guard for the regression this fix resolves.
    container.querySelectorAll("[data-changeset-file]").forEach((card) => {
      expect(card.className).not.toMatch(/overflow-hidden/);
    });
  });

  it("keeps the disposition buttons present + clickable inside the pinned header", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    // Inject the review spy (same convention as the keyboard tests) so this
    // assertion is deterministic regardless of prior-test store state.
    const setReview = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview });
    render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByRole("button", { name: /Review all/ }));

    const looksRight = screen.getAllByTestId("looks-right");
    expect(looksRight.length).toBe(3);
    expect(screen.getAllByTestId("disposition-controls").length).toBe(3);
    expect(screen.getAllByTestId("needs-changes").length).toBe(3);

    // The button in the pinned header is live: clicking the first file's
    // "Looks right" dispatches the reviewed verdict for THAT file.
    await userEvent.click(looksRight[0]!);
    await waitFor(() =>
      expect(setReview).toHaveBeenCalledWith("art_cs", "auth/middleware.ts", "reviewed"),
    );
  });
});

describe("ChangesetArtifact — del-side comments + the collision matrix (#186)", () => {
  // The seeded middleware hunk literally has a `del` at oldLine 26
  // ("const s = await store.get(sid);") AND an `add` at newLine 26
  // ("getAndTouch"). Old-26 and new-26 are DIFFERENT lines in the same file —
  // the discriminator exists to keep their comments from merging. THIS is the
  // headline: on `main` (byLine keyed on newLine, commentable = newLine != null)
  // the del line has no anchor at all and a new-26 comment is the only bucket,
  // so a del-side comment would land on the new-26 row (crossed) — or be
  // impossible to post. Here they must render in their OWN rows.
  it("HEADLINE: an old-26 (removed) comment and a new-26 comment render in their OWN rows, never crossed", () => {
    const art = changeset();
    seed(art, [
      comment({ id: "cmt_old", content: "why delete this getter?", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26, side: "old" } }),
      comment({ id: "cmt_new", content: "getAndTouch looks right", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26 } }),
    ]);
    const { container } = render(<Harness id="art_cs" />);

    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    const newRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:26"]') as HTMLElement;
    expect(oldRow).toBeTruthy();
    expect(newRow).toBeTruthy();
    // Each comment lives in ITS row and NOT the other — the buckets never merged.
    expect(within(oldRow).getByText("why delete this getter?")).toBeInTheDocument();
    expect(within(oldRow).queryByText("getAndTouch looks right")).not.toBeInTheDocument();
    expect(within(newRow).getByText("getAndTouch looks right")).toBeInTheDocument();
    expect(within(newRow).queryByText("why delete this getter?")).not.toBeInTheDocument();
  });

  it("back-compat: a legacy comment with NO side on line 26 renders on the NEW side (absent = new), not the removed row", () => {
    const art = changeset();
    seed(art, [
      comment({ id: "cmt_legacy", content: "legacy note on 26", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26 } }),
    ]);
    const { container } = render(<Harness id="art_cs" />);
    const newRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:26"]') as HTMLElement;
    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    expect(within(newRow).getByText("legacy note on 26")).toBeInTheDocument();
    // The removed row exists (the del line is commentable) but carries no comment.
    expect(oldRow).toBeTruthy();
    expect(within(oldRow).queryByText("legacy note on 26")).not.toBeInTheDocument();
  });

  it("a del line is commentable: the gutter opens a composer headed 'line 26 (removed)'", async () => {
    const art = changeset();
    seed(art);
    const { container } = render(<Harness id="art_cs" />);
    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    expect(oldRow).toBeTruthy();
    // The removed line offers the same + affordance as a new-side line.
    await userEvent.click(within(oldRow).getByRole("button", { name: /add a comment on this line/i }));
    const header = await screen.findByTestId("removed-line-header");
    expect(header).toHaveTextContent("line 26");
    expect(header).toHaveTextContent("(removed)");
    // Suggest is NOT offered for a removed line (no new-side text to replace).
    expect(screen.queryByRole("button", { name: /Suggest edit/i })).not.toBeInTheDocument();
  });

  it("a FULLY-DELETED file has commentable lines throughout (zero-commentable-file gap closed)", () => {
    const art = changeset({
      files: [
        {
          path: "auth/legacy.ts",
          changeType: "deleted",
          hunks: [{
            header: "@@ -1,3 +0,0 @@",
            lines: [
              { kind: "del", content: "export function old() {", oldLine: 1 },
              { kind: "del", content: "  return legacy;", oldLine: 2 },
              { kind: "del", content: "}", oldLine: 3 },
            ],
          }],
        },
      ],
      reviewState: {},
    });
    seed(art);
    const { container } = render(<Harness id="art_cs" />);
    // On `main` this file would have ZERO commentable lines (all del, no newLine).
    for (const ln of [1, 2, 3]) {
      const row = container.querySelector(`[data-comment-anchor="line:auth/legacy.ts:old:${ln}"]`) as HTMLElement;
      expect(row, `del line ${ln} should be commentable`).toBeTruthy();
      expect(within(row).getByRole("button", { name: /add a comment on this line/i })).toBeInTheDocument();
    }
  });

  it("wire shape: posting a del comment sends { filePath, lineStart: 26, lineEnd: 26, side: 'old' } — an exact target, never an event (#187 hazard)", async () => {
    const art = changeset();
    seed(art);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ comment: { id: "srv1" } }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<Harness id="art_cs" />);
    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    await userEvent.click(within(oldRow).getByRole("button", { name: /add a comment on this line/i }));
    await userEvent.type(screen.getByPlaceholderText(/add a comment on this line/i), "keep this — the OAuth path relies on it");
    // Two buttons read "Comment" (the mode tab + the submit) — the submit is last.
    const commentBtns = screen.getAllByRole("button", { name: /^Comment$/ });
    await userEvent.click(commentBtns[commentBtns.length - 1]!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/comments"), expect.anything()));
    const call = fetchMock.mock.calls.find((c) => String(c[0]).includes("/api/comments"))!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.content).toBe("keep this — the OAuth path relies on it");
    expect(body.target).toEqual({
      artifactId: "art_cs",
      filePath: "auth/middleware.ts",
      lineStart: 26,
      lineEnd: 26,
      side: "old",
    });
  });
});

describe("ChangesetArtifact — late follow-up comment lane (#187)", () => {
  it("APPROVED: line gutters + composer stay live, and the composer carries the follow-up honesty marker (no Suggest)", async () => {
    const art = changeset({}, { status: "approved" });
    seed(art);
    const { container } = render(<Harness id="art_cs" />);
    // A new-side line (newLine 26) is still commentable on an approved changeset.
    const newRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:26"]') as HTMLElement;
    expect(newRow).toBeTruthy();
    await userEvent.click(within(newRow).getByRole("button", { name: /add a comment on this line/i }));
    // The honesty marker tells the human the review stays closed.
    expect(await screen.findByTestId("follow-up-lane-hint")).toHaveTextContent(/review stays closed/i);
    // Placeholder is reframed for the follow-up lane…
    expect(screen.getByPlaceholderText(/Follow-up comment on this approved artifact/i)).toBeInTheDocument();
    // …and Suggest edit (a REVIEW action) is withheld in the late lane.
    expect(screen.queryByRole("button", { name: /Suggest edit/i })).not.toBeInTheDocument();
  });

  it("APPROVED: review ACTIONS are gone — no Looks-right, no Approve/Send-back bar, no keyboard review keys", () => {
    const art = changeset({ reviewState: {} }, { status: "approved" });
    seed(art);
    const setReview = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview });
    render(<Harness id="art_cs" />);
    // Per-file disposition controls and the whole-changeset action bar are absent.
    expect(screen.queryByTestId("looks-right")).not.toBeInTheDocument();
    expect(screen.queryByTestId("needs-changes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approve-all")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approve-changeset")).not.toBeInTheDocument();
    expect(screen.queryByTestId("send-back")).not.toBeInTheDocument();
    expect(screen.queryByTestId("reject-approach")).not.toBeInTheDocument();
    // The review keyboard keys are DEAD (listener not bound off-draft).
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    expect(setReview).not.toHaveBeenCalled();
  });

  it("del-side (#186) commenting works in the late lane too — an approved del line opens its 'removed' composer", async () => {
    const art = changeset({}, { status: "approved" });
    seed(art);
    const { container } = render(<Harness id="art_cs" />);
    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    expect(oldRow).toBeTruthy();
    await userEvent.click(within(oldRow).getByRole("button", { name: /add a comment on this line/i }));
    const header = await screen.findByTestId("removed-line-header");
    expect(header).toHaveTextContent("line 26");
    expect(header).toHaveTextContent("(removed)");
    // Late lane still carries the follow-up marker on the del composer.
    expect(screen.getByTestId("follow-up-lane-hint")).toBeInTheDocument();
  });

  it("SUPERSEDED / REJECTED stay comment-locked (the trap statuses get NO late lane)", () => {
    for (const status of ["superseded", "rejected"] as const) {
      const art = changeset({}, { id: "art_cs", status });
      seed(art);
      const { unmount } = render(<Harness id="art_cs" />);
      // The diff still renders, but no line is commentable (no gutter + button).
      expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /add a comment on this line/i })).not.toBeInTheDocument();
      unmount();
      useArtifactStore.getState().reset();
    }
  });

  it("REPLAY locks EVERYTHING — an approved changeset under replay has no comment gutters and no review actions", () => {
    useReplayStore.setState({ active: true });
    const art = changeset({ reviewState: {} }, { status: "approved" });
    seed(art);
    render(<Harness id="art_cs" />);
    expect(screen.getByText(/getAndTouch/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add a comment on this line/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("looks-right")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approve-all")).not.toBeInTheDocument();
  });
});

describe("ChangesetArtifact — suggested edits on the changeset surface (#198a)", () => {
  /** A first-class suggested-edit comment on new-side line 26 of middleware.ts. */
  function suggestionComment(over: Partial<Comment> = {}, sug: Partial<NonNullable<Comment["suggestion"]>> = {}): Comment {
    return comment({
      id: "cmt_sug",
      content: "Suggested edit to auth/middleware.ts:26",
      intent: "suggestion",
      target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26, lineEnd: 26 },
      suggestion: {
        originalText: "const s = await store.getAndTouch(sid);",
        replacementText: "const s = await store.getAndTouch(sid, { sliding: true });",
        lineStart: 26,
        lineEnd: 26,
        state: "pending",
        ...sug,
      },
      ...over,
    });
  }

  it("HEADLINE: a posted suggestion renders as a first-class SuggestionCard (state pill + mini-diff), NOT a plain chip", () => {
    const art = changeset();
    seed(art, [suggestionComment()]);
    render(<Harness id="art_cs" />);
    const card = screen.getByTestId("suggestion-card");
    expect(card).toHaveAttribute("data-state", "pending");
    expect(within(card).getByTestId("suggestion-state-pill")).toHaveTextContent("PENDING");
    // The card's location header carries the changeset file path.
    expect(within(card).getByText(/auth\/middleware\.ts:26/)).toBeInTheDocument();
    // The proposed replacement text renders in the mini unified diff.
    expect(within(card).getByText(/sliding: true/)).toBeInTheDocument();
  });

  it("COUNTERED: the negotiation row (Take the counter / Insist on mine) renders on the changeset card", () => {
    const art = changeset();
    seed(art, [
      suggestionComment({}, { state: "countered", counter: { reason: "keep it explicit", replacementText: "const s = await store.getAndTouch(sid, { slidingWindow: true });" } }),
    ]);
    render(<Harness id="art_cs" />);
    const card = screen.getByTestId("suggestion-card");
    expect(card).toHaveAttribute("data-state", "countered");
    expect(within(card).getByRole("button", { name: /Take the counter/i })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Insist on mine/i })).toBeInTheDocument();
  });

  it("INSISTED: the human-authoritative state pill renders on the changeset card", () => {
    const art = changeset();
    seed(art, [suggestionComment({}, { state: "insisted" })]);
    render(<Harness id="art_cs" />);
    expect(within(screen.getByTestId("suggestion-card")).getByTestId("suggestion-state-pill")).toHaveTextContent("INSISTED");
  });

  it("a suggestion + a plain comment on the same line: the suggestion is a CARD, the comment stays a chip", () => {
    const art = changeset();
    seed(art, [
      suggestionComment(),
      comment({ id: "cmt_plain", content: "also rename this", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26 } }),
    ]);
    render(<Harness id="art_cs" />);
    // The suggestion renders once as a card (never doubled as a chip)…
    expect(screen.getAllByTestId("suggestion-card")).toHaveLength(1);
    // …and the plain comment renders as text alongside it.
    expect(screen.getByText("also rename this")).toBeInTheDocument();
  });

  it("del-side (#186) suggestion RENDERING: a suggestion anchored side:'old' renders as a card on the removed row", () => {
    const art = changeset();
    seed(art, [
      suggestionComment(
        { id: "cmt_sug_old", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 26, lineEnd: 26, side: "old" } },
        { originalText: "const s = await store.get(sid);", replacementText: "// removed intentionally" },
      ),
    ]);
    const { container } = render(<Harness id="art_cs" />);
    const oldRow = container.querySelector('[data-comment-anchor="line:auth/middleware.ts:old:26"]') as HTMLElement;
    expect(oldRow).toBeTruthy();
    expect(within(oldRow).getByTestId("suggestion-card")).toBeInTheDocument();
    expect(within(oldRow).getByText(/removed intentionally/)).toBeInTheDocument();
  });
});

describe("ChangesetArtifact — H1/M1 (#202) open-suggestion approve gate", () => {
  /** An open suggestion on new-side line 26 of the given file. */
  function openSug(filePath: string, state: "pending" | "countered" = "pending", id = "cmt_open"): Comment {
    return comment({
      id,
      content: "prefer this",
      intent: "suggestion",
      target: { artifactId: "art_cs", filePath, lineStart: 26, lineEnd: 26 },
      suggestion: { originalText: "old", replacementText: "new", lineStart: 26, lineEnd: 26, state },
    });
  }

  const allReviewed = {
    reviewState: {
      "auth/middleware.ts": "reviewed",
      "auth/session.ts": "reviewed",
      "auth/session.test.ts": "reviewed",
    },
  };

  it("Approve changeset with an open suggestion shows the confirm (no silent commit)", () => {
    const art = changeset(allReviewed);
    seed(art, [openSug("auth/middleware.ts", "pending")]);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<Harness id="art_cs" />);
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    expect(screen.getByTestId("approve-open-suggestions-confirm")).toBeInTheDocument();
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it("the confirm NAMES the count + states AND lists the files", () => {
    const art = changeset(allReviewed);
    seed(art, [openSug("auth/middleware.ts", "pending", "cmt_a"), openSug("auth/session.ts", "countered", "cmt_b")]);
    render(<Harness id="art_cs" />);
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    const confirm = screen.getByTestId("approve-open-suggestions-confirm");
    expect(confirm).toHaveTextContent(/2 of your suggestions are still open/);
    expect(confirm).toHaveTextContent(/1 pending, 1 countered/);
    const files = screen.getByTestId("approve-confirm-files");
    expect(files).toHaveTextContent("auth/middleware.ts");
    expect(files).toHaveTextContent("auth/session.ts");
  });

  it("'Approve anyway' commits the approve", async () => {
    const art = changeset(allReviewed);
    seed(art, [openSug("auth/middleware.ts", "countered")]);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<Harness id="art_cs" />);
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    await act(async () => { fireEvent.click(screen.getByTestId("approve-anyway")); await Promise.resolve(); });
    expect(updateStatus).toHaveBeenCalledWith("art_cs", "approved", undefined, undefined);
  });

  it("the keyboard ⏎ approve path ALSO hits the gate", () => {
    const art = changeset(allReviewed);
    seed(art, [openSug("auth/middleware.ts", "pending")]);
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<Harness id="art_cs" />);
    act(() => { fireEvent.keyDown(document.body, { key: "Enter" }); });
    expect(screen.getByTestId("approve-open-suggestions-confirm")).toBeInTheDocument();
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it("with NO open suggestion, Approve changeset arms the countdown as before", () => {
    const art = changeset(allReviewed);
    seed(art);
    render(<Harness id="art_cs" />);
    act(() => { fireEvent.click(screen.getByTestId("approve-changeset")); });
    expect(screen.queryByTestId("approve-open-suggestions-confirm")).not.toBeInTheDocument();
    expect(screen.getByTestId("approve-countdown")).toBeInTheDocument();
  });

  it("per-file 'Looks right' on a file with an open suggestion arms a scoped confirm (no review POST)", async () => {
    const art = changeset({ reviewState: {} });
    seed(art, [openSug("auth/middleware.ts", "pending")]);
    const setReview = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ setChangesetFileReview: setReview });
    render(<Harness id="art_cs" />);
    await userEvent.click(screen.getByTestId("looks-right"));
    expect(screen.getByTestId("looks-right-confirm")).toBeInTheDocument();
    expect(setReview).not.toHaveBeenCalled();
    // Confirming marks it.
    await userEvent.click(screen.getByTestId("looks-right-anyway"));
    expect(setReview).toHaveBeenCalledWith("art_cs", "auth/middleware.ts", "reviewed");
  });

  it("the changed-files rail shows a DISTINCT amber badge on a file with an open suggestion", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [openSug("auth/middleware.ts", "pending")]);
    render(<Harness id="art_cs" />);
    const badge = screen.getByTestId("open-suggestion-badge");
    expect(badge).toHaveTextContent("!1");
    expect(badge.className).toMatch(/accent-amber/);
  });
});

describe("ChangesetArtifact — comments still thread (#171 regression guard)", () => {
  it("renders a per-file line comment thread + a cross-file card", () => {
    const art = changeset();
    seed(art, [
      comment({ id: "cmt_line", content: "double check here", target: { artifactId: "art_cs", filePath: "auth/middleware.ts", lineStart: 27 } }),
      comment({ id: "cmt_xf", content: "keep these in sync", target: { artifactId: "art_cs", anchors: [
        { filePath: "auth/middleware.ts", lineStart: 26 },
        { filePath: "auth/session.ts", lineStart: 12 },
      ] } }),
    ]);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByText("double check here")).toBeInTheDocument();
    expect(screen.getByText("CROSS-FILE COMMENT")).toBeInTheDocument();
  });
});

describe("ChangesetArtifact — the 'Explain this' affordance (O2 #230, P2 truth-up)", () => {
  /** The most recent /api/requests POST body. */
  function lastRequestBody(): any {
    const calls = (fetch as any).mock.calls.filter(([u]: any[]) => String(u).includes("/api/requests"));
    return JSON.parse(calls[calls.length - 1][1].body);
  }

  it.each(["draft", "retracted"] as const)("withholds %s file and hunk requests until the tab switches to the changeset's worker", async (status) => {
    const art = changeset({}, { sessionId: "s2", status });
    seed(art);
    vi.stubGlobal("__dpConnectionStore", useConnectionStore);
    useConnectionStore.setState({
      activeSessions: [
        { sessionId: "s1", title: "Worker A", project: "project", artifactCount: 0, live: true },
        { sessionId: "s2", title: "Worker B", project: "project", artifactCount: 1, live: true },
      ],
    });
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.getByText(/Switch to this changeset’s session in the Sessions bar/)).toBeVisible();
    expect(screen.queryByTestId("walk-me-through-file")).not.toBeInTheDocument();
    expect(screen.queryByTestId("walk-me-through-hunk")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Review all/i }));
    expect(screen.queryAllByTestId("walk-me-through-file")).toHaveLength(0);
    expect(screen.queryAllByTestId("walk-me-through-hunk")).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/api/requests"), expect.anything());

    act(() => useConnectionStore.setState({ sessionId: "s2" }));
    expect(screen.queryByText(/Switch to this changeset’s session in the Sessions bar/)).not.toBeInTheDocument();
    expect(screen.getAllByTestId("walk-me-through-file")).toHaveLength(3);
    await userEvent.click(screen.getAllByTestId("walk-me-through-hunk")[0]!);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/requests"),
      expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "X-Session-Id": "s2" }) }),
    );
    expect(lastRequestBody().scope).toMatchObject({ artifactId: art.id, filePath: "auth/middleware.ts" });
  });

  it.each(["retained", "standalone review"] as const)(
    "#907 explains unavailable requests for a %s changeset from another session",
    (sessionKind) => {
      const art = changeset({}, { sessionId: "s2", status: "retracted" });
      seed(art);
      if (sessionKind === "standalone review") {
        useConnectionStore.setState({
          activeSessions: [{ sessionId: "s2", title: "Review", project: "project", artifactCount: 1, reviewState: "open" }],
        });
      }
      render(<ChangesetArtifact artifact={art} />);

      expect(screen.getByText("This tab can’t request explanations for this changeset’s session.")).toBeVisible();
      expect(screen.queryByText(/Switch to this changeset’s session in the Sessions bar/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("walk-me-through-file")).not.toBeInTheDocument();
      expect(screen.queryByTestId("walk-me-through-hunk")).not.toBeInTheDocument();
    },
  );

  it.each(["unbound", "replay"] as const)("omits the unavailable explanation hint while %s", (mode) => {
    const art = changeset({}, { sessionId: "s2" });
    seed(art);
    if (mode === "unbound") useConnectionStore.setState({ sessionId: null });
    else useReplayStore.setState({ active: true });
    render(<ChangesetArtifact artifact={art} />);

    expect(screen.queryByText("This tab can’t request explanations for this changeset’s session.")).not.toBeInTheDocument();
    expect(screen.queryByTestId("walk-me-through-file")).not.toBeInTheDocument();
    expect(screen.queryByTestId("walk-me-through-hunk")).not.toBeInTheDocument();
  });

  it("emits a well-formed scoped explain request naming the active file", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    // The active file is the first (auth/middleware.ts). File-by-file is the
    // default view → one FILE-grain button in its header.
    const btn = screen.getByTestId("walk-me-through-file");
    await userEvent.click(btn);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/requests"),
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = lastRequestBody();
    expect(body.intent).toBe("explain");
    expect(body.text).toContain("auth/middleware.ts");
    expect(body.text).toContain("present_explainer");
    // P2 fix 3 — the scope also travels as data.
    expect(body.source).toBe("walk_me_through");
    expect(body.scope).toEqual({ filePath: "auth/middleware.ts", artifactId: "art_cs" });
  });

  it("offers the affordance for every file in review-all mode", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByRole("button", { name: /Review all/i }));
    // One FILE-grain button per file (3 files) — plus a hunk-grain one per hunk.
    expect(screen.getAllByTestId("walk-me-through-file")).toHaveLength(3);
  });

  /**
   * P2 fix 1 (round-11 MED) — the HUNK grain had ZERO production call sites: the
   * guidance promised "scope to exactly that hunk", every live button emitted
   * {kind:"file"}, and five rendered hunk headers held no button at all. This
   * pins the fix — a hunk header emits a HUNK-scoped request whose line range
   * matches the hunk's actual lines.
   */
  it("a HUNK header emits a hunk-scoped request carrying the hunk's real line range", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    const hunkBtns = screen.getAllByTestId("walk-me-through-hunk");
    expect(hunkBtns).toHaveLength(1); // the active file has one hunk
    expect(hunkBtns[0]).toHaveTextContent("Explain this hunk");
    await userEvent.click(hunkBtns[0]!);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/requests"),
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = lastRequestBody();
    // The fixture hunk's new-side lines are 25, 26, 27.
    expect(body.scope).toEqual({
      filePath: "auth/middleware.ts",
      lineStart: 25,
      lineEnd: 27,
      side: "new",
      oldStart: 26,
      oldEnd: 26,
      removedLineCount: 1,
      artifactId: "art_cs",
    });
    expect(body.text).toContain("25–27");
    expect(body.text).toMatch(/not a whole-file tour/i);
    expect(body.source).toBe("walk_me_through");
    // P2 review F1/F2 — the fixture hunk is MIXED (one del at old 26), so the
    // side is explicit and the removed line rides along.
    expect(body.scope.side).toBe("new");
    expect(body.scope.oldStart).toBe(26);
    expect(body.text).toContain("also removes 1 line (PRE-change line 26)");
  });

  /**
   * P2 review F1 (merge-blocker) — a pure-deletion hunk in a DELETED file used to
   * emit bare old-side numbers under an "authoritative" clause: the agent opens
   * the path at those lines in the working tree, where the file no longer exists.
   */
  it("a DELETED file's hunk emits side:old + fileRemoved and says the lines are gone", async () => {
    const art = changeset({
      reviewState: {},
      files: [
        {
          path: "auth/legacy-session.ts",
          changeType: "deleted",
          hunks: [{
            header: "@@ -8,2 +0,0 @@",
            lines: [
              { kind: "del", content: "export function legacyTouch() {}", oldLine: 8 },
              { kind: "del", content: "// superseded by getAndTouch", oldLine: 9 },
            ],
          }],
        },
      ],
    });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByTestId("walk-me-through-hunk"));
    await waitFor(() => expect((fetch as any).mock.calls.length).toBeGreaterThan(0));
    const body = lastRequestBody();
    expect(body.scope).toEqual({
      filePath: "auth/legacy-session.ts",
      lineStart: 8,
      lineEnd: 9,
      side: "old",
      removedLineCount: 2,
      fileRemoved: true,
      artifactId: "art_cs",
    });
    expect(body.text).toMatch(/NO LONGER EXIST in the working tree/);
    expect(body.text).toContain("which this changeset DELETES");
  });

  /**
   * P2 review F3 — the one-row header fix must not eat the FILENAME: `truncate`
   * ellipsizes from the right, so a deep path rendered as "packages/…src…" with
   * the file under review invisible. The directory is the disposable half.
   */
  it("the header keeps the BASENAME whole and truncates only the directory", () => {
    const deep = "packages/mcp-server/src/mcp/tools/check-feedback-delivery.ts";
    const art = changeset({
      reviewState: {},
      files: [{ path: deep, changeType: "modified", hunks: [{ lines: [{ kind: "add", content: "x", newLine: 3 }] }] }],
    });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    const basename = screen.getByTestId("changeset-file-basename");
    expect(basename).toHaveTextContent("check-feedback-delivery.ts");
    // The basename never shrinks; the directory carries the truncation.
    expect(basename.className).toContain("shrink-0");
    expect(basename.className).not.toContain("truncate");
    const label = screen.getByTestId("changeset-file-path");
    expect(label).toHaveAttribute("title", deep);
    expect(label.firstElementChild!.className).toContain("truncate");
  });

  it("every rendered hunk header carries the hunk affordance (review-all: 3 hunks)", async () => {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    await userEvent.click(screen.getByRole("button", { name: /Review all/i }));
    expect(screen.getAllByTestId("walk-me-through-hunk")).toHaveLength(3);
  });

  it("withholds the hunk affordance when the agent supplied no line numbers (never a bogus range)", () => {
    const art = changeset({
      reviewState: {},
      files: [
        {
          path: "a.ts",
          changeType: "modified",
          hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "ctx", content: "no numbers here" }] }],
        },
      ],
    });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.queryByTestId("walk-me-through-hunk")).not.toBeInTheDocument();
    // The file-grain affordance still stands.
    expect(screen.getByTestId("walk-me-through-file")).toBeInTheDocument();
  });
});

/**
 * S2 (round-14 "THE DEFAULTS") — the WHAT-in-prose. `ChangesetContent.summary`
 * has existed since #171 but was rendered NOWHERE (verified: content-types.ts:512
 * holds it; the renderer showed it nowhere). It now renders as a purpose line at
 * the top, above the file list — and only when present.
 */
describe("ChangesetArtifact — the summary purpose line (S2)", () => {
  it("renders content.summary as a prose line above the file list", () => {
    const art = changeset({ summary: "Centralize the sliding-window refresh so every route inherits it." });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    const summary = screen.getByTestId("changeset-summary");
    expect(summary).toHaveTextContent("Centralize the sliding-window refresh so every route inherits it.");
    // It sits ABOVE the file rail (the "Changed files" heading) — the reader
    // learns what the change is FOR before scanning files.
    const filesHeading = screen.getByText("Changed files");
    expect(summary.compareDocumentPosition(filesHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("renders nothing when summary is absent (today's layout unchanged)", () => {
    const art = changeset({ summary: undefined });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.queryByTestId("changeset-summary")).not.toBeInTheDocument();
  });

  it("renders nothing for a blank/whitespace-only summary", () => {
    const art = changeset({ summary: "   " });
    seed(art);
    render(<ChangesetArtifact artifact={art} />);
    expect(screen.queryByTestId("changeset-summary")).not.toBeInTheDocument();
  });
});

describe("ChangesetArtifact — T3 (round-14 LOW display riders)", () => {
  it("item 1: threads cap → a tall file_map visual is bounded in a 60vh well (can't bury the diff)", () => {
    const art = changeset({
      visuals: [{ id: "fm", kind: "file_map", title: "What this PR touches", files: [{ path: "a.ts", change: "create" }] }],
    });
    seed(art);
    const { container } = render(<Harness id="art_cs" />);
    const well = container.querySelector('[data-dp-visual-cap="true"]');
    expect(well).not.toBeNull();
    expect(well?.className).toContain("max-h-[60vh]");
    // The visual BODY (the file tree) lives inside the capped well.
    expect(within(well as HTMLElement).getByText("a.ts")).toBeInTheDocument();
  });

  it("item 2: the RISK chip is a SOLID-amber warning (text-inverse on amber), NOT the dim-amber your-turn family", () => {
    const art = changeset({ risks: ["touches auth"] });
    seed(art);
    render(<Harness id="art_cs" />);
    const chip = screen.getByText(/touches auth/).closest("span")!;
    // Distinct warning treatment: solid amber fill + inverse text (the AA-pinned
    // solid-amber pairing) — not the dim-amber the waiting/count/status lane uses.
    expect(chip.className).toContain("bg-accent-amber");
    expect(chip.className).toContain("text-text-inverse");
    expect(chip.className).not.toContain("bg-accent-amber-dim");
    expect(chip.className).not.toContain("text-accent-amber");
  });

  it("item 3: the idle action cue names the two-level sequence (review each file → then the changeset)", () => {
    const art = changeset({ reviewState: {} }); // all pending → the first-timer idle state
    seed(art);
    render(<Harness id="art_cs" />);
    const status = screen.getByTestId("action-status");
    expect(status).toHaveTextContent(/mark each file above Looks right . Needs changes and the changeset verdict follows/i);
  });
});

describe("ChangesetArtifact — U1 the WHERE-overlay (findings pinned to the file rail)", () => {
  /** A findings ("research") artifact in the same session (s1) as the changeset. */
  function findings(findingList: Array<Record<string, unknown>>, over: Partial<Artifact> = {}): Artifact {
    return {
      id: "art_findings",
      sessionId: "s1",
      type: "research",
      version: 1,
      parentId: null,
      title: "What I found",
      status: "draft",
      content: { summary: "review", findings: findingList },
      agentReasoning: null,
      createdAt: "2026-08-23T10:00:00.000Z",
      updatedAt: "2026-08-23T10:00:00.000Z",
      ...over,
    } as Artifact;
  }

  function ev(filePath: string, lineStart = 26) {
    return { filePath, lineStart, lineEnd: lineStart, snippet: "code", explanation: "why" };
  }

  it("badges a changed file with the count + severity of the findings that anchor to it", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        { category: "security", title: "Session fixation", detail: "d", significance: "high", severity: "high", evidence: [ev("auth/middleware.ts")] },
        { category: "style", title: "Naming", detail: "d", significance: "low", severity: "low", evidence: [ev("auth/middleware.ts", 40)] },
      ]),
    ]);
    render(<Harness id="art_cs" />);
    const badge = screen.getByTestId("finding-overlay-badge");
    expect(badge).toHaveTextContent("2");
    // Accessible name spells out the severity — the signal is NOT color-only.
    expect(badge).toHaveAttribute("aria-label", expect.stringContaining("high risk"));
    expect(badge).toHaveAttribute("aria-label", expect.stringContaining("Session fixation"));
  });

  it("a finding matching no changed file paints NO badge", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        { category: "perf", title: "N+1", detail: "d", significance: "high", severity: "high", evidence: [ev("api/other.ts")] },
      ]),
    ]);
    render(<Harness id="art_cs" />);
    expect(screen.queryByTestId("finding-overlay-badge")).not.toBeInTheDocument();
  });

  it("THE U2 SEAM — a finding whose evidence has NO filePath badges nothing and does not crash", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        // U2 makes filePath optional (doc-anchored). No filePath → no code badge.
        { category: "contract", title: "Ambiguous clause", detail: "d", significance: "high", evidence: [{ lineStart: 3, snippet: "clause", explanation: "why" }] },
      ]),
    ]);
    expect(() => render(<Harness id="art_cs" />)).not.toThrow();
    expect(screen.queryByTestId("finding-overlay-badge")).not.toBeInTheDocument();
  });

  it("the badge navigates to the pinned finding (dp:focus-artifact + finding anchor)", async () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        { category: "security", title: "Session fixation", detail: "d", significance: "high", severity: "high", evidence: [ev("auth/middleware.ts")] },
      ]),
    ]);
    render(<Harness id="art_cs" />);
    const events: Array<{ artifactId?: string; anchorKey?: string }> = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("dp:focus-artifact", listener);
    try {
      await userEvent.click(screen.getByTestId("finding-overlay-badge"));
    } finally {
      window.removeEventListener("dp:focus-artifact", listener);
    }
    expect(events).toContainEqual({ artifactId: "art_findings", anchorKey: "finding:0" });
  });

  it("the badge is a real button, a SIBLING of the file-select button (never nested — no nested-interactive a11y break)", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        { category: "security", title: "Session fixation", detail: "d", significance: "high", severity: "high", evidence: [ev("auth/middleware.ts")] },
      ]),
    ]);
    render(<Harness id="art_cs" />);
    const badge = screen.getByTestId("finding-overlay-badge");
    expect(badge.tagName).toBe("BUTTON");
    // The file-select button carries the row title; the badge must not live inside it.
    const fileSelect = screen.getByTitle("modified auth/middleware.ts");
    expect(fileSelect.contains(badge)).toBe(false);
  });

  it("renders in both themes (light + dark) without crashing", () => {
    const art = changeset({ reviewState: {} });
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.setAttribute("data-theme", theme);
      seed(art, [], [
        findings([
          { category: "security", title: "Session fixation", detail: "d", significance: "high", severity: "high", evidence: [ev("auth/middleware.ts")] },
        ]),
      ]);
      const { unmount } = render(<Harness id="art_cs" />);
      expect(screen.getByTestId("finding-overlay-badge")).toHaveTextContent("1");
      unmount();
    }
    document.documentElement.removeAttribute("data-theme");
  });

  it("ignores findings from a DIFFERENT session", () => {
    const art = changeset({ reviewState: {} });
    seed(art, [], [
      findings([
        { category: "security", title: "Foreign", detail: "d", significance: "high", severity: "high", evidence: [ev("auth/middleware.ts")] },
      ], { id: "art_foreign", sessionId: "s2" }),
    ]);
    render(<Harness id="art_cs" />);
    expect(screen.queryByTestId("finding-overlay-badge")).not.toBeInTheDocument();
  });
});

describe("ChangesetArtifact — X3 all-new-file coloring", () => {
  // Walk up from a rendered line's content span to its `.flex.group` row div.
  function rowFor(text: string): HTMLElement {
    let el: HTMLElement | null = screen.getByText(text);
    while (el && !el.className.includes("group")) el = el.parentElement;
    if (!el) throw new Error(`no row for "${text}"`);
    return el;
  }
  // Walk up to the file's diff-body container (the one that carries the edge rule).
  function diffBodyFor(text: string): HTMLElement {
    let el: HTMLElement | null = screen.getByText(text);
    while (el && !el.className.includes("leading-[20px]")) el = el.parentElement;
    if (!el) throw new Error(`no diff body for "${text}"`);
    return el;
  }

  // The default factory already carries an all-added file (auth/session.test.ts:
  // added, one add line, 0 dels) AND a mixed modified file (auth/middleware.ts:
  // adds + a del) — the exact contrast X3 turns on.
  const ADDED_LINE = "test('touch refreshes', () => {});";
  const MIXED_ADD = "const s = await store.getAndTouch(sid);";
  const MIXED_DEL = "const s = await store.get(sid);";

  async function renderAllStacked() {
    const art = changeset({ reviewState: {} });
    seed(art);
    render(<Harness id="art_cs" />);
    // Review-all stacks every file's diff in one scroll so all rows render.
    await userEvent.click(screen.getByRole("button", { name: /Review all/ }));
  }

  it("an all-added file drops the per-line green bg, shows the New-file pill + the green edge rule", async () => {
    await renderAllStacked();
    // No green add-fill on the all-added line…
    expect(rowFor(ADDED_LINE).className).not.toContain("bg-accent-green-dim/30");
    // …but the concentrated signal is present: the header pill (+1) and the
    // subtle green left-edge rule on the diff body.
    const pill = screen.getByTestId("new-file-pill");
    expect(pill).toHaveTextContent("New file · +1");
    expect(diffBodyFor(ADDED_LINE).className).toContain("border-accent-green/50");
  });

  it("keeps the green `+` gutter marker on the all-added line (marker-not-fill)", async () => {
    await renderAllStacked();
    const row = rowFor(ADDED_LINE);
    // The single-glyph `+` marker span (the fixed-width gutter glyph, NOT the
    // comment-composer "+" button) stays green even though the fill is gone.
    const mark = Array.from(row.querySelectorAll("span")).find(
      (s) => s.textContent === "+" && s.className.includes("w-5"),
    );
    expect(mark).toBeDefined();
    expect(mark!.className).toContain("text-accent-green");
  });

  it("a mixed added-and-deleted file keeps normal green/red diff coloring + no pill/edge", async () => {
    await renderAllStacked();
    expect(rowFor(MIXED_ADD).className).toContain("bg-accent-green-dim/30");
    expect(rowFor(MIXED_DEL).className).toContain("bg-accent-red-dim/30");
    // The mixed file's diff body carries no all-added edge rule.
    expect(diffBodyFor(MIXED_ADD).className).not.toContain("border-accent-green/50");
    // Exactly one New-file pill in the whole stacked view (the lone added file).
    expect(screen.getAllByTestId("new-file-pill")).toHaveLength(1);
  });

  it("a would-be all-added file WITH a deletion (deletions > 0) never trips allAdded", async () => {
    const art = changeset({
      reviewState: {},
      files: [
        {
          path: "src/rewrite.ts",
          // Arrives as `added` but carries a del — a partial edit, not a fresh file.
          changeType: "added",
          hunks: [{ lines: [
            { kind: "add", content: "const a = 1;", newLine: 1 },
            { kind: "del", content: "const gone = 0;", oldLine: 1 },
          ] }],
        },
      ],
    });
    seed(art);
    render(<Harness id="art_cs" />);
    await userEvent.click(screen.getByRole("button", { name: /Review all/ }));
    // deletions === 1 → keeps full coloring, no pill, no edge.
    expect(rowFor("const a = 1;").className).toContain("bg-accent-green-dim/30");
    expect(screen.queryByTestId("new-file-pill")).not.toBeInTheDocument();
    expect(diffBodyFor("const a = 1;").className).not.toContain("border-accent-green/50");
  });

  it("commenting anchors on the all-added file are unaffected", async () => {
    await renderAllStacked();
    // The new-side line-1 comment anchor still exists (a draft changeset stays
    // commentable) — the coloring change never touches the gutter/anchor plumbing.
    expect(document.querySelector('[data-comment-anchor="line:auth/session.test.ts:1"]')).not.toBeNull();
  });
});

describe("ChangesetArtifact — X2 large-PR split chip", () => {
  function part(id: string, feature: string | undefined, createdAt: string, over: Partial<Artifact> = {}): Artifact {
    return changeset({ reviewState: {} }, { id, featureId: feature, createdAt, title: id, ...over });
  }

  it("shows 'Part of <feature> · N of M' when ≥2 live same-feature changesets exist", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T10:00:00.000Z");
    const p2 = part("art_cs2", "auth-rework", "2026-04-17T11:00:00.000Z");
    const p3 = part("art_cs3", "auth-rework", "2026-04-17T12:00:00.000Z");
    seed(art, [], [p2, p3]);
    render(<Harness id="art_cs" />);
    const chip = screen.getByTestId("changeset-split-chip");
    expect(chip).toHaveTextContent("auth-rework");
    expect(chip).toHaveTextContent("1 of 3");
  });

  it("orders by createdAt — the later part reads 2 of 2", () => {
    const first = part("art_first", "auth-rework", "2026-04-17T10:00:00.000Z");
    const art = part("art_cs", "auth-rework", "2026-04-17T11:00:00.000Z");
    seed(art, [], [first]);
    render(<Harness id="art_cs" />);
    expect(screen.getByTestId("changeset-split-chip")).toHaveTextContent("2 of 2");
  });

  it("is absent for a lone tagged changeset (only one part)", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T10:00:00.000Z");
    seed(art);
    render(<Harness id="art_cs" />);
    expect(screen.queryByTestId("changeset-split-chip")).not.toBeInTheDocument();
  });

  it("is absent for an untagged changeset", () => {
    const art = part("art_cs", undefined, "2026-04-17T10:00:00.000Z");
    const sib = part("art_cs2", undefined, "2026-04-17T11:00:00.000Z");
    seed(art, [], [sib]);
    render(<Harness id="art_cs" />);
    expect(screen.queryByTestId("changeset-split-chip")).not.toBeInTheDocument();
  });

  it("excludes superseded/revised predecessors from the count", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T11:00:00.000Z");
    const supersededPredecessor = part("art_old", "auth-rework", "2026-04-17T10:00:00.000Z", { status: "superseded" });
    seed(art, [], [supersededPredecessor]);
    render(<Harness id="art_cs" />);
    // Only one LIVE part remains → no chip.
    expect(screen.queryByTestId("changeset-split-chip")).not.toBeInTheDocument();
  });

  it("excludes a REVISED predecessor specifically (not just superseded)", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T11:00:00.000Z");
    const revisedPredecessor = part("art_v1", "auth-rework", "2026-04-17T10:00:00.000Z", { status: "revised" });
    seed(art, [], [revisedPredecessor]);
    render(<Harness id="art_cs" />);
    // The `status === "revised"` branch drops the predecessor → one live part → no chip.
    expect(screen.queryByTestId("changeset-split-chip")).not.toBeInTheDocument();
  });

  it("the 3-way double-count trap: v1(revised→v2) + B reads '2 of 2', never '3 of 3'", () => {
    // Feature F: B is the earlier live part, v1 was revised INTO v2 (predecessor,
    // excluded), and v2 (art_cs) is the later live part we render. The revised v1
    // must not inflate the count — live parts are B + v2, and v2 is the 2nd.
    const partB = part("art_B", "auth-rework", "2026-04-17T10:00:00.000Z");
    const v1 = part("art_v1", "auth-rework", "2026-04-17T11:00:00.000Z", { status: "revised" });
    const v2 = part("art_cs", "auth-rework", "2026-04-17T12:00:00.000Z");
    seed(v2, [], [partB, v1]);
    render(<Harness id="art_cs" />);
    const chip = screen.getByTestId("changeset-split-chip");
    expect(chip).toHaveTextContent("2 of 2");
    expect(chip).not.toHaveTextContent("3 of 3");
    expect(chip).not.toHaveTextContent("of 3");
  });

  it("ignores same-feature changesets from a DIFFERENT session", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T10:00:00.000Z");
    const foreign = part("art_foreign", "auth-rework", "2026-04-17T11:00:00.000Z", { sessionId: "s2" });
    seed(art, [], [foreign]);
    render(<Harness id="art_cs" />);
    expect(screen.queryByTestId("changeset-split-chip")).not.toBeInTheDocument();
  });

  it("the chip is advisory — it never gates the approve action", () => {
    const art = part("art_cs", "auth-rework", "2026-04-17T10:00:00.000Z");
    const p2 = part("art_cs2", "auth-rework", "2026-04-17T11:00:00.000Z");
    seed(art, [], [p2]);
    render(<Harness id="art_cs" />);
    // The chip renders AND the whole-changeset action is fully live alongside it.
    expect(screen.getByTestId("changeset-split-chip")).toBeInTheDocument();
    const approve = screen.getByTestId("approve-all");
    expect(approve).toBeEnabled();
    // The chip is not itself an interactive control.
    expect(screen.getByTestId("changeset-split-chip").tagName).not.toBe("BUTTON");
  });
});

describe("#452 review — a draft changeset can be dismissed from its own review area", () => {
  // The file's convention: stub the store action (earlier tests replace it too).
  it("two-step 'Dismiss — overcome by new information' marks the changeset obsolete (the old PendingBanner ✕ was the only path)", async () => {
    seed(changeset());
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<Harness id="art_cs" />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss — overcome by new information" }));
    expect(updateStatus).not.toHaveBeenCalled(); // the first click only arms
    fireEvent.click(screen.getByRole("button", { name: /Dismiss\? \(can't be undone\)/ }));
    await waitFor(() => expect(updateStatus).toHaveBeenCalledWith("art_cs", "obsolete", undefined));
  });

  it("'Keep it' backs out without dismissing", () => {
    seed(changeset());
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    useArtifactStore.setState({ updateArtifactStatus: updateStatus });
    render(<Harness id="art_cs" />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss — overcome by new information" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.getByRole("button", { name: "Dismiss — overcome by new information" })).toBeInTheDocument();
    expect(updateStatus).not.toHaveBeenCalled();
  });
});

