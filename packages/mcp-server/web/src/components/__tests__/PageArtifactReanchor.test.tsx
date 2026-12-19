/**
 * #727 — re-anchoring an orphaned page comment from the companion: the
 * Orphaned row's Re-anchor, pick mode (frame anchor or the outline's Move
 * here) → confirm → POST /api/comments/:id/reanchor, and the pins, queue state
 * and toasts that follow. No optimistic update: the row moves only when the
 * daemon's reply (or its broadcast) lands.
 *
 * `fetch` is a small fake of the daemon's re-anchor route (version check,
 * compare-and-swap on the re-anchor count, append, End admission), not a
 * call-recording mock: the store's request is answered the way the route in
 * http/routes.ts answers it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Comment, HtmlAnchor } from "@deeppairing/shared";
import { pageArtifact } from "@deeppairing/shared/__fixtures__/artifacts";
import { PageArtifact, headingAnchor } from "../artifacts/PageArtifact";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useToastStore } from "../../stores/toast";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { OFFLINE_ACT_REASON } from "../../hooks/useOfflineReason";

// --- the fake daemon --------------------------------------------------------

interface FakeDaemon {
  /** Each page version the daemon has: id → version. */
  versions: Record<string, number>;
  /** The page version that is the chain head (a re-anchor onto another is stale). */
  head: { id: string; version: number };
  /** Refuse every write as the #711 End admission does. */
  admission: "open" | "session_closing" | "session_ended";
  /** Moves made by "another tab" before this one's request lands. */
  otherTab?: HtmlAnchor;
  requests: Array<{ url: string; body: any }>;
  /** Hold the reply until the test calls the returned release. */
  hold?: Promise<void>;
  /** Run while the request is in flight, before the reply (e.g. a broadcast). */
  inFlight?: () => void;
}

let daemon: FakeDaemon;

function json(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, clone() { return this; } };
}

function storedComment(id: string): Comment | undefined {
  return Object.values(useArtifactStore.getState().comments).flat().find((c) => c.id === id);
}

async function fakeFetch(input: RequestInfo, init?: RequestInit) {
  const url = String(input);
  // The daemon's copy of the comment is what it held when the request
  // arrived; anything the test does while the request is in flight comes after.
  const arrived = /\/comments\/([^/]+)\/reanchor$/.exec(url);
  const snapshot = arrived ? storedComment(arrived[1]!) : undefined;
  if (arrived) {
    if (daemon.hold) await daemon.hold;
    daemon.inFlight?.();
  }
  const m = /\/api\/comments\/([^/]+)\/reanchor$/.exec(url);
  if (!m || init?.method !== "POST") return Promise.resolve(json(200, {}));
  const body = JSON.parse(String(init.body));
  daemon.requests.push({ url, body });
  if (daemon.admission !== "open") {
    return Promise.resolve(json(409, { error: "refused", code: daemon.admission }));
  }
  const current = snapshot;
  if (!current) return Promise.resolve(json(404, { code: "comment_not_in_session" }));
  // The daemon's copy: what this tab has, plus any move another tab made.
  const serverReanchors = [...(current.reanchors ?? [])];
  if (daemon.otherTab) {
    serverReanchors.push({ htmlAnchor: daemon.otherTab, artifactId: daemon.head.id, version: daemon.head.version, at: "2026-01-03T00:00:00.000Z" });
  }
  // As the route: the anchor must be on the version it names (400), then the
  // store's chain-head check (409 page_version_stale).
  const pageVersion = daemon.versions[body.artifactId];
  if (pageVersion === undefined) return Promise.resolve(json(404, { code: "artifact_not_in_session" }));
  if (body.htmlAnchor.version !== pageVersion) {
    return Promise.resolve(json(400, { code: "validation_error", error: `htmlAnchor.version: must be ${pageVersion}` }));
  }
  if (body.artifactId !== daemon.head.id) {
    return Promise.resolve(json(409, {
      code: "page_version_stale",
      successor: daemon.head,
      message: `This page has a newer version (v${daemon.head.version}).`,
    }));
  }
  if (body.expectedReanchors !== serverReanchors.length) {
    return Promise.resolve(json(409, {
      code: "comment_reanchor_conflict",
      comment: { ...current, reanchors: serverReanchors },
      message: "This comment was moved in another tab. Its current spot is shown.",
    }));
  }
  const comment: Comment = {
    ...current,
    reanchors: [...serverReanchors, { htmlAnchor: body.htmlAnchor, artifactId: body.artifactId, version: body.htmlAnchor.version, at: new Date().toISOString() }],
  };
  return Promise.resolve(json(200, { status: "reanchored", commentId: comment.id, requeued: false, comment }));
}

// --- frame helpers (as in PageArtifact.test.tsx) ----------------------------

const frame = () => document.querySelector("iframe");

function fakeFrameWindow() {
  const iframe = frame()!;
  const win = { postMessage: vi.fn() };
  Object.defineProperty(iframe, "contentWindow", { value: win, configurable: true });
  return win;
}

/** As the annotator does: name the frame document the message comes from. */
const named = (data: unknown) =>
  data && typeof data === "object" && !("doc" in data)
    ? { ...data, doc: document.querySelector("iframe[data-dp-doc]")?.getAttribute("data-dp-doc") }
    : data;

function fromFrame(source: unknown, data: unknown, opts: { frameFocused?: boolean } = {}) {
  const dispatch = () =>
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: named(data), source: source as MessageEventSource }));
    });
  if (opts.frameFocused === false) return dispatch();
  Object.defineProperty(document, "activeElement", { get: () => frame(), configurable: true });
  try {
    dispatch();
  } finally {
    delete (document as any).activeElement;
  }
}

const lastPins = (win: { postMessage: ReturnType<typeof vi.fn> }) =>
  win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any;

function pinsStatus(win: { postMessage: ReturnType<typeof vi.fn> }, found: boolean[]) {
  if (!lastPins(win)) fromFrame(win, { dp: "ready" });
  fromFrame(win, { dp: "pins-status", found, key: lastPins(win).key });
}

const OLD: HtmlAnchor = { kind: "text", locator: "p", quote: "Old wording that the agent removed", version: 1 } as HtmlAnchor;
const NEW_SPOT = { kind: "cell", locator: "table tr:nth-of-type(2) > td:nth-of-type(2)", quote: "Up to 60s", table: { row: "TTL expiry", col: "Staleness" } };
const OUTLINE = {
  dp: "outline",
  headings: [
    { level: 1, text: "Cache invalidation", locator: "#cache" },
    { level: 2, text: "Options", locator: "#options > h2:nth-of-type(1)" },
  ],
  pins: [] as number[],
  changes: [] as number[],
};

const human = (id: string, extra: Partial<Comment> = {}): Comment => ({
  id,
  sessionId: "sess_1",
  target: { artifactId: pageArtifact.id, htmlAnchor: OLD },
  parentCommentId: null,
  author: "human",
  content: `note ${id}`,
  acknowledged: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

const live = () => screen.getByTestId("page-live-region").textContent ?? "";
const toasts = () => useToastStore.getState().toasts;

/** Render with one comment whose spot the frame can't find (Orphaned). */
function renderOrphaned(extra: Partial<Comment> = {}) {
  useArtifactStore.getState().addComment(human("cmt_1", extra));
  const r = render(<PageArtifact artifact={pageArtifact} />);
  const win = fakeFrameWindow();
  pinsStatus(win, [false]);
  return { ...r, win };
}

beforeEach(() => {
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(pageArtifact);
  useToastStore.setState({ toasts: [] });
  useConnectionStore.setState({ reviewEnded: null, sessionId: null } as any);
  daemon = {
    versions: { [pageArtifact.id]: pageArtifact.version },
    head: { id: pageArtifact.id, version: pageArtifact.version },
    admission: "open",
    requests: [],
  };
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} } as any);
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => {
  vi.unstubAllGlobals();
  useConnectionStore.setState({ reviewEnded: null, sessionId: null } as any);
});

describe("PageArtifact — re-anchor an orphaned comment (#727)", () => {
  it("pick → confirm → move: the frame's next anchor goes to the confirm step, not the composer, then posts once", async () => {
    const { win } = renderOrphaned();
    const row = screen.getByTestId("page-annotation");
    expect(row).toHaveAttribute("data-state", "orphaned");
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));

    const bar = screen.getByTestId("page-reanchor-bar");
    expect(bar).toHaveTextContent("Pick the new spot for comment 1 (“Old wording that the agent removed”). Esc cancels.");
    // Focus goes to the bar; pointing is on so a click in the page is the spot.
    expect(document.activeElement).toBe(within(bar).getByTestId("page-reanchor-cancel"));
    const mode = win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "mode").at(-1);
    // #856 — picking a spot shows the hover outline even in reading mode.
    expect(mode).toMatchObject({ annotate: true, hover: true });
    expect(live()).toMatch(/^Re-anchoring comment 1\./);

    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    // Confirm, not the composer; nothing sent yet.
    expect(screen.queryByTestId("page-anchor-composer")).not.toBeInTheDocument();
    const confirm = screen.getByTestId("page-reanchor-confirm");
    expect(confirm).toHaveTextContent("Move comment 1: “Old wording that the agent removed” → “Up to 60s”");
    expect(document.activeElement).toBe(confirm);
    expect(live()).toMatch(/Move comment 1 from “Old wording that the agent removed” to “Up to 60s”\?/);
    expect(daemon.requests).toHaveLength(0);

    await userEvent.click(within(confirm).getByTestId("page-reanchor-move"));
    await waitFor(() => expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument());
    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]!.body).toEqual({
      artifactId: pageArtifact.id,
      htmlAnchor: { ...NEW_SPOT, version: pageArtifact.version },
      expectedReanchors: 0,
    });
    // The daemon's comment is applied: target untouched, the move appended.
    const stored = storedComment("cmt_1")!;
    expect(stored.target.htmlAnchor).toEqual(OLD);
    expect(stored.reanchors).toHaveLength(1);
    expect(live()).toBe("Comment 1 moved to “Up to 60s”.");
    // The row shows its new spot and that it was moved; focus is back on it.
    const moved = screen.getByTestId("page-annotation");
    expect(within(moved).getByTestId("page-annotation-reanchored")).toHaveTextContent("Re-anchored on v1");
    expect(within(moved).getByText(/Up to 60s/)).toBeInTheDocument();
    expect(document.activeElement).toBe(moved);
  });

  it("pins are drawn at the new anchor; the old found report no longer applies until the frame re-reports", async () => {
    const { win } = renderOrphaned();
    expect(lastPins(win).anchors[0]).toMatchObject({ quote: OLD.quote });
    const keyBefore = lastPins(win).key;
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(lastPins(win).anchors[0]).toMatchObject({ kind: "cell", quote: "Up to 60s" }));
    expect(lastPins(win).key).not.toBe(keyBefore);
    // The stale "not found" report (old pin list) is ignored: not Orphaned.
    expect(screen.getByTestId("page-annotation")).not.toHaveAttribute("data-state", "orphaned");
    // The frame finds the new spot.
    pinsStatus(win, [true]);
    expect(screen.getByTestId("page-annotation")).toHaveAttribute("data-state", "open");
    expect(screen.queryByTestId("page-annotation-reanchor")).not.toBeInTheDocument();
  });

  it("a stored re-anchor pins at its spot on first render, and a file-watch orphan entry it supersedes is ignored", async () => {
    const moved = human("cmt_1", {
      reanchors: [{ htmlAnchor: { ...NEW_SPOT, version: 1 } as HtmlAnchor, artifactId: pageArtifact.id, version: 1, at: "2026-01-02T00:00:00.000Z" }],
    });
    useArtifactStore.getState().addComment(moved);
    // Control: a comment the human never moved stays orphaned by the entry.
    useArtifactStore.getState().addComment(human("cmt_2", { createdAt: "2026-01-01T00:00:01.000Z" }));
    const orphan = (commentId: string) => ({ commentId, kind: "text", quote: OLD.quote, locator: "p", version: 1 });
    const recorded = {
      ...pageArtifact,
      fileWatch: {
        recorded: {
          at: "2026-01-01T12:00:00.000Z", sourcePath: "docs/cache-options.html", fromArtifactId: "art_page_000",
          fromVersion: 1, carriedCount: 0, orphaned: [orphan("cmt_1"), orphan("cmt_2")],
        },
      },
    } as any;
    render(<PageArtifact artifact={recorded} />);
    const win = fakeFrameWindow();
    fromFrame(win, { dp: "ready" });
    expect(lastPins(win).anchors[0]).toMatchObject({ kind: "cell", quote: "Up to 60s" });
    expect(lastPins(win).anchors[1]).toMatchObject({ quote: OLD.quote });
    await userEvent.click(screen.getByTestId("page-queue-filter-all"));
    const state = (id: string) => screen.getAllByTestId("page-annotation").find((r) => r.getAttribute("data-comment-id") === id)!.getAttribute("data-state");
    expect(state("cmt_1")).toBe("open");
    expect(state("cmt_2")).toBe("orphaned");
  });

  it("outline Move here proposes a section anchor on the heading, confirmed before it posts", async () => {
    const { win } = renderOrphaned();
    fromFrame(win, OUTLINE);
    expect(screen.queryAllByTestId("page-outline-move-here")).toHaveLength(0);
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fireEvent.click(screen.getByTestId("page-outline-toggle"));
    const rail = screen.getByTestId("page-outline");
    await userEvent.click(within(rail).getByRole("button", { name: "Move comment 1 here: Cache invalidation" }));
    const confirm = screen.getByTestId("page-reanchor-confirm");
    expect(confirm).toHaveTextContent("→ “Cache invalidation” (in “Cache invalidation”)");
    expect(document.activeElement).toBe(confirm);
    expect(daemon.requests).toHaveLength(0);
    await userEvent.click(within(confirm).getByTestId("page-reanchor-move"));
    await waitFor(() => expect(daemon.requests).toHaveLength(1));
    expect(daemon.requests[0]!.body.htmlAnchor).toEqual({
      kind: "element",
      locator: "#cache",
      quote: "Cache invalidation",
      section: { heading: "Cache invalidation", id: "cache" },
      version: 1,
    });
  });

  it("headingAnchor: #id → section id; any other locator keeps the heading's locator with no id", () => {
    expect(headingAnchor({ level: 2, text: " Options ", locator: "#options > h2:nth-of-type(1)" }, 3)).toEqual({
      kind: "element", locator: "#options > h2:nth-of-type(1)", quote: "Options", section: { heading: "Options" }, version: 3,
    });
  });

  it("Escape (and Cancel) leave pick mode with nothing sent; the next frame anchor opens the composer again", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    expect(screen.getByTestId("page-reanchor-confirm")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    expect(live()).toBe("Re-anchoring cancelled. Comment 1 was not moved.");
    // Focus returns to the comment's row.
    expect(document.activeElement).toBe(screen.getByTestId("page-annotation"));
    // Cancel from the bar, and Escape forwarded by the frame (pre-Run), too.
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    await userEvent.click(screen.getByTestId("page-reanchor-cancel"));
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "key", key: "escape" });
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    expect(daemon.requests).toHaveLength(0);
    expect(storedComment("cmt_1")!.reanchors).toBeUndefined();
    // Out of pick mode, an anchor opens the composer as usual.
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    expect(screen.getByTestId("page-anchor-composer")).toBeInTheDocument();
  });

  it("page_version_stale: toasts 'Page is now vN; pick again', leaves pick mode, changes nothing", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    daemon.versions.art_page_002 = 2;
    daemon.head = { id: "art_page_002", version: 2 };
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(toasts().some((t) => t.title === "Page is now v2; pick again")).toBe(true));
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    expect(storedComment("cmt_1")!.reanchors).toBeUndefined();
    expect(live()).toBe("Comment 1 was not moved.");
  });

  it("comment_reanchor_conflict: applies the daemon's current comment and toasts", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    daemon.otherTab = { kind: "element", locator: "h1", quote: "Cache invalidation", version: 1 } as HtmlAnchor;
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(toasts().some((t) => t.title === "This comment was moved in another tab")).toBe(true));
    const stored = storedComment("cmt_1")!;
    expect(stored.reanchors).toHaveLength(1);
    expect(stored.reanchors![0]!.htmlAnchor.quote).toBe("Cache invalidation");
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    // The pin follows the other tab's move.
    expect(lastPins(win).anchors[0]).toMatchObject({ locator: "h1" });
  });

  it.each([
    ["session_ended", "This review has ended"],
    ["session_closing", "This review is closing"],
  ] as const)("%s: toasts, nothing applied", async (code, title) => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    daemon.admission = code;
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(toasts().some((t) => t.title === title)).toBe(true));
    expect(storedComment("cmt_1")!.reanchors).toBeUndefined();
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
  });

  it.each(["retracted", "approved"] as const)("no Re-anchor on a %s page (read-only, or closed for moves)", (status) => {
    useArtifactStore.getState().addComment(human("cmt_1"));
    render(<PageArtifact artifact={{ ...pageArtifact, status }} />);
    pinsStatus(fakeFrameWindow(), [false]);
    expect(screen.getByTestId("page-annotation")).toHaveAttribute("data-state", "orphaned");
    expect(screen.queryByTestId("page-annotation-reanchor")).not.toBeInTheDocument();
  });

  it("no Re-anchor once the bound review has ended", () => {
    useArtifactStore.getState().addComment(human("cmt_1"));
    act(() => {
      useConnectionStore.setState({ sessionId: "sess_1", reviewEnded: { code: "session_ended" } } as any);
    });
    render(<PageArtifact artifact={pageArtifact} />);
    pinsStatus(fakeFrameWindow(), [false]);
    expect(screen.getByTestId("page-annotation")).toHaveAttribute("data-state", "orphaned");
    expect(screen.queryByTestId("page-annotation-reanchor")).not.toBeInTheDocument();
  });

  it("an ending review mid-pick leaves pick mode", async () => {
    renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    expect(screen.getByTestId("page-reanchor-bar")).toBeInTheDocument();
    act(() => {
      useConnectionStore.setState({ sessionId: "sess_1", reviewEnded: { code: "session_ended" } } as any);
    });
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
  });

  it("only Orphaned rows of your own plain comments offer it (not open rows, rule-outs or at the cap)", async () => {
    useArtifactStore.getState().addComment(human("cmt_1"));
    useArtifactStore.getState().addComment(human("cmt_2", { createdAt: "2026-01-01T00:00:01.000Z", ruleOut: { description: "x", stanceId: "s" } as any }));
    useArtifactStore.getState().addComment(human("cmt_3", {
      createdAt: "2026-01-01T00:00:02.000Z",
      reanchors: Array.from({ length: 10 }, (_, k) => ({ htmlAnchor: OLD, artifactId: pageArtifact.id, version: 1, at: `2026-01-02T00:00:0${k}.000Z` })),
    }));
    useArtifactStore.getState().addComment(human("cmt_4", { createdAt: "2026-01-01T00:00:03.000Z" }));
    render(<PageArtifact artifact={pageArtifact} />);
    pinsStatus(fakeFrameWindow(), [false, false, false, true]);
    await userEvent.click(screen.getByTestId("page-queue-filter-all"));
    const buttons = screen.getAllByTestId("page-annotation-reanchor");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName("Re-anchor comment 1");
  });

  it("offline: Re-anchor is disabled with the offline reason, and nothing is posted", async () => {
    act(() => {
      useConnectionStore.setState({ connected: false } as any);
      useConnectionGraceStore.setState({ everConnected: true, graceOver: true } as any);
    });
    try {
      renderOrphaned();
      const button = screen.getByTestId("page-annotation-reanchor");
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute("title", OFFLINE_ACT_REASON);
      await userEvent.click(button);
      expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
      expect(daemon.requests).toHaveLength(0);
    } finally {
      useConnectionStore.setState({ connected: false } as any);
      useConnectionGraceStore.setState({ everConnected: false, graceOver: false } as any);
    }
  });

  it("a re-anchor after the revision that addressed it reopens the comment", () => {
    useArtifactStore.getState().addComment(human("cmt_1", {
      addressedIn: { artifactId: pageArtifact.id, version: 1, at: "2026-01-02T00:00:00.000Z" } as any,
      reanchors: [{ htmlAnchor: { ...NEW_SPOT, version: 1 } as HtmlAnchor, artifactId: pageArtifact.id, version: 1, at: "2026-01-03T00:00:00.000Z" }],
    }));
    render(<PageArtifact artifact={pageArtifact} />);
    pinsStatus(fakeFrameWindow(), [true]);
    expect(screen.getByTestId("page-annotation")).toHaveAttribute("data-state", "open");
    expect(screen.getByTestId("page-annotation-state")).toHaveTextContent("Reopened");
  });

  // --- #755 review ---------------------------------------------------------

  const moveTo = (quote: string, at: string, n = 1) => ({
    htmlAnchor: { kind: "element", locator: `#gone-${n}`, quote, version: 1 } as HtmlAnchor,
    artifactId: pageArtifact.id,
    version: 1,
    at,
  });

  it("P2 — a move from another tab mid-pick: sends the count seen at pick start, so the daemon refuses with a conflict (no silent second move)", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    // Another tab moved it to a spot this version doesn't have either: still Orphaned.
    act(() => {
      useArtifactStore.getState().updateComment({ ...storedComment("cmt_1")!, reanchors: [moveTo("elsewhere", "2026-01-02T00:00:00.000Z")] });
    });
    pinsStatus(win, [false]);
    expect(screen.getByTestId("page-reanchor-confirm")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(toasts().some((t) => t.title === "This comment was moved in another tab")).toBe(true));
    expect(daemon.requests[0]!.body.expectedReanchors).toBe(0);
    const stored = storedComment("cmt_1")!;
    expect(stored.reanchors).toHaveLength(1);
    expect(stored.reanchors![0]!.htmlAnchor.quote).toBe("elsewhere");
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
  });

  it("P2 — another tab moving it to a spot this version has ends pick mode once the frame finds it", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    act(() => {
      useArtifactStore.getState().updateComment({ ...storedComment("cmt_1")!, reanchors: [moveTo("Cache invalidation", "2026-01-02T00:00:00.000Z")] });
    });
    // Not checked yet: still picking.
    expect(screen.getByTestId("page-reanchor-bar")).toBeInTheDocument();
    pinsStatus(win, [true]);
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    expect(live()).toBe("Re-anchoring stopped: comment 1 no longer needs a new spot (Open).");
    expect(daemon.requests).toHaveLength(0);
  });

  it("P2 — resolving the comment mid-pick ends pick mode, says so, and restores pointing", async () => {
    const { win } = renderOrphaned();
    // Pointing off before picking.
    await userEvent.click(screen.getByRole("button", { name: /pointing: on/i }));
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    expect(screen.getByRole("button", { name: /pointing: on/i })).toBeInTheDocument();
    act(() => {
      useArtifactStore.getState().updateComment({ ...storedComment("cmt_1")!, humanResolvedAt: "2026-01-05T00:00:00.000Z" });
    });
    expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument();
    expect(live()).toBe("Re-anchoring stopped: comment 1 no longer needs a new spot (Resolved by you).");
    expect(screen.getByRole("button", { name: /pointing: off/i })).toBeInTheDocument();
    const mode = win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "mode").at(-1);
    expect(mode).toMatchObject({ annotate: false });
    expect(daemon.requests).toHaveLength(0);
  });

  it("P3-3 — cancelling restores the pointing state from before picking", async () => {
    renderOrphaned();
    await userEvent.click(screen.getByRole("button", { name: /pointing: on/i }));
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    expect(screen.getByRole("button", { name: /pointing: on/i })).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("page-reanchor-cancel"));
    expect(screen.getByRole("button", { name: /pointing: off/i })).toBeInTheDocument();
  });

  it("P3-1/P3-2 — while moving: Cancel is disabled, Escape is ignored, a frame anchor doesn't replace the spot", async () => {
    const { win } = renderOrphaned();
    let release!: () => void;
    daemon.hold = new Promise<void>((r) => { release = r; });
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    expect(screen.getByTestId("page-reanchor-move")).toHaveTextContent("Moving…");
    expect(screen.getByTestId("page-reanchor-cancel")).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    fromFrame(win, { dp: "key", key: "escape" });
    fromFrame(win, { dp: "anchor", anchor: { kind: "element", locator: "h1", quote: "Cache invalidation" } });
    expect(screen.getByTestId("page-reanchor-confirm")).toBeInTheDocument();
    expect(screen.getByTestId("page-reanchor-new")).toHaveTextContent("Up to 60s");
    await act(async () => { release(); });
    await waitFor(() => expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument());
    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]!.body.htmlAnchor.quote).toBe("Up to 60s");
    expect(live()).toBe("Comment 1 moved to “Up to 60s”.");
  });

  it("P3-4 — the move's broadcast landing before the slower reply is kept (the reply doesn't overwrite it)", async () => {
    const { win } = renderOrphaned();
    await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
    fromFrame(win, { dp: "anchor", anchor: NEW_SPOT });
    daemon.inFlight = () => {
      // The daemon's comment_updated for this move, already carrying a later
      // field (the agent read it), arrives before the HTTP reply.
      useArtifactStore.getState().updateComment({
        ...storedComment("cmt_1")!,
        acknowledged: true,
        reanchors: [{ htmlAnchor: { ...NEW_SPOT, version: 1 } as HtmlAnchor, artifactId: pageArtifact.id, version: 1, at: "2026-01-02T00:00:00.000Z" }],
      });
    };
    await userEvent.click(screen.getByTestId("page-reanchor-move"));
    await waitFor(() => expect(screen.queryByTestId("page-reanchor-bar")).not.toBeInTheDocument());
    // The reply carries the daemon's copy from before (acknowledged:false).
    const stored = storedComment("cmt_1")!;
    expect(stored.acknowledged).toBe(true);
    expect(stored.reanchors).toHaveLength(1);
    expect(stored.reanchors![0]!.at).toBe("2026-01-02T00:00:00.000Z");
  });
});
