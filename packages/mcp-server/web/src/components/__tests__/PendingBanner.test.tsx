import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PendingBanner, NextActionCard, NeedsYouAnnouncer, focusOpenedArtifact } from "../PendingBanner";
import { NextUpBar } from "../NextUpBar";
import { TurnIndicator } from "../TurnIndicator";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { usePreflightBlockStore } from "../../stores/preflightBlocks";
import { useReplayStore } from "../../stores/replay";

const art = (over: any) =>
  ({ id: "a", type: "research", title: "t", status: "draft", version: 1, createdAt: "2026-01-01T00:00:00.000Z", content: { summary: "s", findings: [] }, ...over }) as any;
const decision = (id: string, title: string, over: any = {}) => {
  const { content, ...rest } = over;
  return art({ id, type: "decision", title, ...rest, content: { context: "x", options: [], decisionId: `dec_${id}`, ...content } });
};

/** The two bar-OFF surfaces as App + ArtifactPanel mount them. */
function Surfaces({ inView = null }: { inView?: string | null }) {
  return (
    <>
      <PendingBanner visibleSelectedArtifactId={inView} />
      <NextActionCard visibleSelectedArtifactId={inView} />
    </>
  );
}
const strip = () => screen.getByRole("region", { name: "Waiting for you" });
const card = () => screen.getByTestId("next-action-card");
const openWaiting = async (user = userEvent.setup()) => {
  await user.click(screen.getByTestId("waiting-disclosure"));
  return within(screen.getByRole("list", { name: "Also waiting for you" }));
};
const rowTitles = (list: ReturnType<typeof within>) =>
  list.getAllByRole("listitem").map((r: HTMLElement) => within(r).getAllByRole("button")[0]!.childNodes[0]!.textContent);

beforeEach(() => {
  useArtifactStore.getState().reset();
  useConnectionStore.setState({
    connected: true, hydrated: true, sessionId: "s1", activeSessions: [{ sessionId: "s1", live: true }],
    staleDaemon: false, snapshotUnavailable: false, sessionConflict: false,
  } as any);
  usePreflightBlockStore.setState({ blocks: [], lastSeenAt: null } as any);
  useReplayStore.setState({ active: false, exiting: false } as any);
});
// #430 slice 1 (Sol review) — store reset() resets data, not methods: restore
// every spy so each test sees a fresh method.
afterEach(() => {
  vi.restoreAllMocks();
});
const seed = (...artifacts: any[]) => useArtifactStore.setState({ artifacts: artifacts.map((a) => ({ sessionId: "s1", ...a })), selectedArtifactId: null });

describe("#430 — the queue strip", () => {
  it("hides when nothing is waiting", () => {
    useArtifactStore.getState().addArtifact(art({ id: "a1", status: "approved" }));
    const { container } = render(<Surfaces />);
    expect(container).toBeEmptyDOMElement();
  });

  it("counts drafts of all reviewable types (incl. code_change, not just decision/plan)", () => {
    useArtifactStore.getState().addArtifact(art({ id: "cc", type: "code_change", title: "edit x", content: { filePath: "x", changeType: "modify", before: "a", after: "b", reasoning: "r" } }));
    // J2b — a single draft is auto-selected on arrival (stepping down); deselect.
    useArtifactStore.getState().selectArtifact(null);
    render(<Surfaces />);
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("1 waiting");
    expect(screen.queryByText(/items? waiting for you/)).not.toBeInTheDocument();
  });

  it("the rest of the queue sits behind ONE named disclosure, in priority order, each row with its lane; a row opens its item", async () => {
    seed(...[0, 1, 2, 3, 4].map((i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })));
    render(<Surfaces />);
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("5 waiting");
    const toggle = screen.getByRole("button", { name: /4 more waiting/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const list = await openWaiting();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).not.toHaveAttribute("hidden");
    expect(rowTitles(list)).toEqual(["draft 1", "draft 2", "draft 3", "draft 4"]);
    expect(list.getAllByRole("listitem")[0]).toHaveTextContent("DECIDE");
    await userEvent.click(list.getByRole("button", { name: "draft 3" }));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("d3");
  });

  it("#642 item 6 — a high-stakes decision other than the lead gets the red token, which opens it; the list marks it ▲ High", async () => {
    seed(...[0, 1, 2, 3, 4].map((i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z`, ...(i === 4 ? { content: { stakes: "high" } } : {}) })));
    render(<Surfaces />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).toContain("draft 0");
    const token = screen.getByRole("button", { name: /1 high-stakes decision waiting — open draft 4/i });
    expect(token).toHaveTextContent("+1 high decision");
    expect(token).toHaveClass("text-accent-red");
    const list = await openWaiting();
    const high = list.getAllByRole("listitem").find((r) => r.textContent?.includes("draft 4"))!;
    expect(high).toHaveTextContent("▲ High");
    await userEvent.click(token);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("d4");
  });

  it("a high-stakes LEAD is marked ▲ High on the card, and the token does not repeat it", () => {
    seed(art({ id: "f_old", title: "Old finding" }), decision("hd", "Backfill before cutover?", { createdAt: "2026-01-03T00:00:00.000Z", content: { stakes: "high" } }));
    render(<Surfaces />);
    expect(within(card()).getByText("Backfill before cutover?")).toBeInTheDocument();
    expect(within(card()).getByText("▲ High")).toHaveClass("text-accent-red");
    expect(screen.queryByText(/high decision/i)).not.toBeInTheDocument();
  });

  it("no disclosure when only the lead is waiting", () => {
    seed(art({ id: "other", status: "approved" }), decision("d1", "pick a cache"));
    render(<Surfaces />);
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("1 waiting");
    expect(screen.queryByTestId("waiting-disclosure")).not.toBeInTheDocument();
  });

  it("J2b (#212) — strip AND card step down when the ONE pending draft is the card in view", () => {
    useArtifactStore.getState().addArtifact(art({ id: "only", type: "code_change", title: "edit x", content: { filePath: "x", changeType: "modify", before: "a", after: "b", reasoning: "r" } }));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("only");
    const { container } = render(<Surfaces inView="only" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("J2b — STILL shows when the single pending draft is NOT in view, and for 2+ pending", () => {
    useArtifactStore.getState().addArtifact(art({ id: "seen", status: "approved" }));
    useArtifactStore.getState().addArtifact(decision("draft1", "pick a cache"));
    const { unmount } = render(<Surfaces inView="seen" />);
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("1 waiting");
    expect(card()).toHaveAttribute("data-lead-state", "elsewhere");
    unmount();
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(decision("d1", "a"));
    useArtifactStore.getState().addArtifact(decision("d2", "b"));
    render(<Surfaces inView="d1" />);
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("2 waiting");
    expect(card()).toHaveAttribute("data-lead-state", "in-view");
  });

  it("UX5 — dismiss is two-step: first click confirms, second marks obsolete; closing the list disarms it", async () => {
    seed(decision("d0", "lead"), decision("d1", "pick a cache", { createdAt: "2026-01-02T00:00:00.000Z" }));
    const spy = vi.spyOn(useArtifactStore.getState(), "updateArtifactStatus").mockResolvedValue();
    const user = userEvent.setup();
    render(<Surfaces />);
    let list = await openWaiting(user);
    await user.click(list.getByRole("button", { name: /^dismiss pick a cache$/i }));
    expect(spy).not.toHaveBeenCalled();
    expect(list.getByText("Dismiss?")).toBeInTheDocument();
    // Close and reopen: the armed dismiss does not survive.
    await user.keyboard("{Escape}");
    list = await openWaiting(user);
    expect(list.queryByText("Dismiss?")).not.toBeInTheDocument();
    await user.click(list.getByRole("button", { name: /^dismiss pick a cache$/i }));
    await user.click(list.getByRole("button", { name: /^confirm dismiss pick a cache$/i }));
    expect(spy).toHaveBeenCalledWith("d1", "obsolete");
  });

  it("dismiss disables with the reason in replay", async () => {
    seed(decision("d0", "lead"), decision("d1", "pick a cache", { createdAt: "2026-01-02T00:00:00.000Z" }));
    useReplayStore.setState({ active: true } as any);
    render(<Surfaces />);
    const list = await openWaiting();
    const dismiss = list.getByRole("button", { name: /^dismiss pick a cache$/i });
    expect(dismiss).toBeDisabled();
    expect(dismiss).toHaveAttribute("title", "Not available while replaying");
  });
});

describe("#430 — the waiting disclosure (not a menu)", () => {
  const five = () => seed(...[0, 1, 2, 3, 4].map((i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })));

  it("is a disclosure: no menu roles; Escape closes and returns focus to the toggle", async () => {
    five();
    const user = userEvent.setup();
    render(<Surfaces />);
    const toggle = screen.getByTestId("waiting-disclosure");
    const list = await openWaiting(user);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(toggle).not.toHaveAttribute("aria-haspopup");
    list.getAllByRole("button")[0]!.focus();
    await user.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
  });

  it("an outside click closes it", async () => {
    five();
    const user = userEvent.setup();
    render(<><button>outside</button><Surfaces /></>);
    await openWaiting(user);
    await user.click(screen.getByRole("button", { name: "outside" }));
    expect(screen.getByTestId("waiting-disclosure")).toHaveAttribute("aria-expanded", "false");
  });

  it("removal focus: next row → previous row → strip when the list empties", async () => {
    five();
    const user = userEvent.setup();
    render(<Surfaces />);
    const list = await openWaiting(user);
    const rowOpen = (t: string) => list.getByRole("button", { name: t });
    // A middle row leaves while focused: the NEXT row takes focus.
    rowOpen("draft 2").focus();
    act(() => { useArtifactStore.setState((s) => ({ artifacts: s.artifacts.filter((a) => a.id !== "d2") })); });
    expect(document.activeElement).toBe(rowOpen("draft 3"));
    // The LAST row leaves while focused: the previous row takes focus.
    rowOpen("draft 4").focus();
    act(() => { useArtifactStore.setState((s) => ({ artifacts: s.artifacts.filter((a) => a.id !== "d4") })); });
    expect(document.activeElement).toBe(rowOpen("draft 3"));
    // Every row leaves: the strip region (the stable fallback) takes focus.
    rowOpen("draft 3").focus();
    act(() => { useArtifactStore.setState((s) => ({ artifacts: s.artifacts.filter((a) => a.id === "d0") })); });
    expect(screen.queryByTestId("waiting-disclosure")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(strip());
  });

  it("removal focus falls back to the toggle when no neighbouring row survives but rows remain", async () => {
    seed(decision("d0", "lead"), decision("d1", "one", { createdAt: "2026-01-02T00:00:00.000Z" }), decision("d2", "two", { createdAt: "2026-01-03T00:00:00.000Z" }));
    const user = userEvent.setup();
    render(<Surfaces />);
    const list = await openWaiting(user);
    list.getByRole("button", { name: "one" }).focus();
    // d1 and d2 both leave; a new d3 arrives: no neighbour survives.
    act(() => { useArtifactStore.setState({ artifacts: [decision("d0", "lead"), decision("d3", "three", { createdAt: "2026-01-04T00:00:00.000Z" })].map((a) => ({ sessionId: "s1", ...a })) }); });
    expect(document.activeElement).toBe(screen.getByTestId("waiting-disclosure"));
  });

  it("Sol B4 — when dismissing the last other item unmounts the WHOLE strip, focus lands on the visible artifact's heading", async () => {
    seed(decision("a", "Item A"), decision("b", "Item B", { createdAt: "2026-01-02T00:00:00.000Z" }));
    act(() => { useArtifactStore.getState().selectArtifact("a"); });
    const user = userEvent.setup();
    render(<><Surfaces inView="a" /><div data-dp-pane data-artifact-id="a"><h2>Item A heading</h2></div></>);
    const list = await openWaiting(user);
    list.getByRole("button", { name: "Dismiss Item B" }).focus();
    // B goes (as a confirmed dismiss's obsolete write lands): one draft, in view → J2b steps down.
    act(() => { useArtifactStore.setState((st) => ({ artifacts: st.artifacts.filter((x) => x.id !== "b") })); });
    expect(screen.queryByRole("region", { name: "Waiting for you" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Item A heading" }));
  });

  it("Sol #832 — when the CARD unmounts with a focused Why (the other item resolved), focus lands on the open artifact's heading", async () => {
    seed(decision("a", "Item A"), decision("b", "Item B", { createdAt: "2026-01-02T00:00:00.000Z" }));
    act(() => { useArtifactStore.getState().selectArtifact("a"); });
    render(<><Surfaces inView="a" /><div data-dp-pane data-artifact-id="a"><h2>Item A heading</h2></div></>);
    const why = within(card()).getByTestId("card-details-toggle");
    why.focus();
    expect(why).toHaveFocus();
    act(() => { useArtifactStore.setState((st) => ({ artifacts: st.artifacts.filter((x) => x.id !== "b") })); });
    expect(screen.queryByTestId("next-action-card")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Item A heading" }));
  });

  it("Sol #832 — recovery skips a heading under a hidden wrapper and moves on down the chain (here, to ⋯)", () => {
    seed(decision("a", "Item A"), decision("b", "Item B", { createdAt: "2026-01-02T00:00:00.000Z" }));
    act(() => { useArtifactStore.getState().selectArtifact("a"); });
    render(<>
      <button type="button" data-diagnostics-trigger>Diagnostics</button>
      <Surfaces inView="a" />
      <div style={{ visibility: "hidden" }}><div data-dp-pane data-artifact-id="a"><h2>Hidden A heading</h2></div></div>
    </>);
    within(card()).getByTestId("card-details-toggle").focus();
    act(() => { useArtifactStore.setState((st) => ({ artifacts: st.artifacts.filter((x) => x.id !== "b") })); });
    expect(screen.queryByTestId("next-action-card")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Diagnostics" }));
  });

  it("Sol B4 — an async removal while the disclosure toggle is focused hands focus to the surviving strip", () => {
    seed(decision("a", "Item A"), decision("b", "Item B", { createdAt: "2026-01-02T00:00:00.000Z" }), decision("c", "Item C", { createdAt: "2026-01-03T00:00:00.000Z" }));
    render(<Surfaces />);
    screen.getByTestId("waiting-disclosure").focus();
    act(() => { useArtifactStore.setState((st) => ({ artifacts: st.artifacts.filter((x) => x.id === "a") })); });
    expect(screen.queryByTestId("waiting-disclosure")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(strip());
  });

  describe("scroll cue", () => {
    // happy-dom has no layout: give list rows a fixed 20px geometry and the list
    // a 100px viewport so the cue's arithmetic is exercised.
    const restore: Array<() => void> = [];
    const stub = (proto: object, key: string, get: (this: HTMLElement) => number) => {
      const prev = Object.getOwnPropertyDescriptor(proto, key);
      Object.defineProperty(proto, key, { configurable: true, get });
      restore.push(() => { if (prev) Object.defineProperty(proto, key, prev); else delete (proto as any)[key]; });
    };
    const isList = (el: Element) => el.getAttribute("aria-label") === "Also waiting for you";
    beforeEach(() => {
      const isRow = (el: HTMLElement) => el.tagName === "LI" && !!el.parentElement && isList(el.parentElement);
      stub(HTMLElement.prototype, "offsetHeight", function () { return isRow(this) ? 20 : 0; });
      stub(HTMLElement.prototype, "offsetTop", function () { return isRow(this) ? Array.from(this.parentElement!.children).indexOf(this) * 20 : 0; });
      stub(HTMLElement.prototype, "clientHeight", function () { return isList(this) ? 100 : 0; });
    });
    afterEach(() => { while (restore.length) restore.pop()!(); });

    it("a long list shows an aria-hidden 'N more below' that updates on scroll and goes at the end", async () => {
      seed(...Array.from({ length: 9 }, (_, i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })));
      render(<Surfaces />);
      await openWaiting();
      // 8 rows of 20px in a 100px viewport: rows 6-8 (centres 110+) are below.
      const cue = screen.getByTestId("waiting-more-below");
      expect(cue).toHaveAttribute("aria-hidden", "true");
      expect(cue).toHaveTextContent("3 more below");
      const list = screen.getByRole("list", { name: "Also waiting for you" });
      list.scrollTop = 40;
      fireEvent.scroll(list);
      expect(screen.getByTestId("waiting-more-below")).toHaveTextContent("1 more below");
      list.scrollTop = 60;
      fireEvent.scroll(list);
      expect(screen.queryByTestId("waiting-more-below")).not.toBeInTheDocument();
    });

    it("a short list has no cue", async () => {
      seed(...[0, 1, 2].map((i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })));
      render(<Surfaces />);
      await openWaiting();
      expect(screen.queryByTestId("waiting-more-below")).not.toBeInTheDocument();
    });
  });
});

/**
 * #430 — the next-action card. The lead is the attention model's `next` (most
 * consequential first), with why / if-ignored / after copy from
 * lib/attentionCopy — the SAME copy the opt-in Next-up bar shows.
 */
describe("#430 — the next-action card", () => {
  const BRIEF_CONTEXT = "Decide alone: naming\nWill ask: none\nRisk class: escalated\nWhy: touches the Stop hook\nReview: packet";
  const finding = art({ id: "f_old", type: "research", title: "Old finding", createdAt: "2026-01-01T00:00:00.000Z", content: { summary: "Cache misses 88%", findings: [] } });
  const brief = art({
    id: "brief", type: "spec", title: "Worker-stop notice", createdAt: "2026-01-02T00:00:00.000Z",
    content: { objective: "Tell the lead when a worker stops", requirements: [], context: BRIEF_CONTEXT, tasks: [{ title: "a" }, { title: "b" }, { title: "c" }] },
  });
  const BRIEF_LINE = "REVIEW Worker-stop notice · Risk: escalated · Approval required before this work proceeds · Approve → the brief's 3 tasks can proceed · Request changes → Claude revises the brief";

  it("the delegate brief is blocking: it leads over an OLDER finding, with risk and conditional 'Approve → … N tasks can proceed'", async () => {
    seed(finding, brief);
    render(<Surfaces />);
    const lead = screen.getByTestId("pending-next");
    expect(lead.getAttribute("data-next-copy")).toBe(BRIEF_LINE);
    expect(lead).toHaveTextContent("Risk: escalated");
    expect(screen.getByTestId("pending-if-ignored")).toHaveTextContent("Approval required before this work proceeds");
    expect(screen.getByTestId("pending-why")).toHaveTextContent("Tell the lead when a worker stops");
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("2 waiting");
    const list = await openWaiting();
    expect(rowTitles(list)).toEqual(["Old finding"]);
  });

  it("a later decision outranks an older finding; alone, the finding says it is not blocking", () => {
    seed(finding, decision("d1", "Pick a store", { createdAt: "2026-01-03T00:00:00.000Z", content: { context: "Two stores fit" } }));
    const { unmount } = render(<Surfaces />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).toMatch(/^DECIDE Pick a store · Your choice is needed before this work proceeds · Claude continues with the option you pick$/);
    unmount();
    seed(finding, art({ id: "other", status: "approved", title: "Done" }));
    render(<Surfaces />);
    expect(screen.getByTestId("pending-if-ignored")).toHaveTextContent("Not blocking — Claude can keep working");
  });

  it("a demo item is tagged Demo; a live one is not; the count is unchanged", () => {
    seed(art({ id: "demo_d", sessionId: "demo_1", type: "research", title: "Scripted finding", content: { summary: "s", findings: [] } }), art({ id: "other", status: "approved", title: "Done" }));
    const { unmount } = render(<Surfaces />);
    expect(within(screen.getByTestId("pending-next")).getByTestId("demo-tag")).toHaveTextContent("Demo");
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("1 waiting");
    unmount();
    seed(finding, art({ id: "other", status: "approved", title: "Done" }));
    render(<Surfaces />);
    expect(screen.queryByTestId("demo-tag")).not.toBeInTheDocument();
  });

  it("no pulse — on the strip, the card or TurnIndicator", () => {
    seed(finding, brief);
    const { container } = render(<><Surfaces /><TurnIndicator /></>);
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });

  it("the card (bar OFF) and the Next-up bar (bar ON) render the SAME copy for the same item", () => {
    seed(finding, brief);
    const { unmount } = render(<Surfaces />);
    const banner = screen.getByTestId("pending-next").getAttribute("data-next-copy");
    const bannerAfter = screen.getByTestId("pending-after").textContent;
    unmount();
    render(<NextUpBar />);
    const bar = screen.getByTestId("next-up-bar");
    expect(bar.getAttribute("data-next-copy")).toBe(banner);
    expect(banner).toBe(BRIEF_LINE);
    expect(bar).toHaveTextContent(bannerAfter!);
  });

  it.each([
    { state: "exited", ownerLive: false, ifIgnored: "Claude has exited — this waits for the session to resume", after: "Saved — Claude acts on your verdict when the session resumes" },
    { state: "live", ownerLive: true, ifIgnored: "Approval required before this work proceeds", after: "Approve → Claude executes 1 step" },
  ])("both lead surfaces describe the $state owner even when the other session differs", ({ ownerLive, ifIgnored, after }) => {
    seed(finding, art({ id: "plan", type: "plan", sessionId: "s2", title: "Rate limiting plan", content: { steps: [{ description: "Run a dry run", reasoning: "Check recovery" }] } }));
    useConnectionStore.setState({
      activeSessions: [
        { sessionId: "s1", title: "Sibling review", project: "", artifactCount: 1, live: !ownerLive },
        { sessionId: "s2", title: "Rate limiting", project: "", artifactCount: 1, live: ownerLive },
      ],
    });
    const { unmount } = render(<Surfaces />);
    const bannerCopy = screen.getByTestId("pending-next").getAttribute("data-next-copy");
    expect(screen.getByTestId("pending-if-ignored")).toHaveTextContent(ifIgnored);
    expect(screen.getByTestId("pending-after")).toHaveTextContent(after);
    unmount();
    render(<NextUpBar />);
    expect(screen.getByTestId("next-up-bar")).toHaveAttribute("data-next-copy", bannerCopy);
  });

  it("reach governs the copy: exited / replay never promise the build", () => {
    seed(finding, brief);
    useConnectionStore.setState({ activeSessions: [{ sessionId: "s1", live: false }] } as any);
    const { unmount } = render(<Surfaces />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).not.toContain("can proceed");
    expect(screen.getByTestId("pending-if-ignored")).toHaveTextContent("Claude has exited — this waits for the session to resume");
    unmount();
    useReplayStore.setState({ active: true } as any);
    render(<Surfaces />);
    expect(screen.getByTestId("pending-after")).toHaveTextContent("Replay is read-only");
  });

  it("lead in view: one row with an In view pill and a Why/Details toggle, no Open it", () => {
    seed(finding, brief);
    render(<Surfaces inView="brief" />);
    expect(card()).toHaveAttribute("data-lead-state", "in-view");
    expect(within(card()).getByText("In view")).toBeInTheDocument();
    expect(within(card()).queryByText("Next")).not.toBeInTheDocument();
    expect(within(card()).queryByRole("button", { name: /open next item/i })).not.toBeInTheDocument();
    expect(within(card()).getByTestId("card-details-toggle")).toHaveTextContent(/Why/);
  });

  it("lead elsewhere: a Next pill, and 'Open it' named for its item opens it and hands focus to its heading", async () => {
    seed(finding, brief);
    const user = userEvent.setup();
    const { rerender } = render(<Surfaces inView="f_old" />);
    expect(card()).toHaveAttribute("data-lead-state", "elsewhere");
    expect(within(card()).getByText("Next")).toBeInTheDocument();
    expect(within(card()).getByText("You are looking at a different item. This one is next.")).toHaveClass("sr-only");
    const open = within(card()).getByRole("button", { name: "Open next item: Worker-stop notice" });
    expect(open).toHaveTextContent("Open it");
    await user.click(open);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("brief");
    // The pane mounts after the selection, as ArtifactPanel's does.
    rerender(<><Surfaces inView="brief" /><div data-dp-pane data-artifact-id="brief"><h2>Worker-stop notice</h2></div></>);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Worker-stop notice" })));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("the Details/Why disclosure: aria-expanded + aria-controls, and the full title, Why and After inside", async () => {
    seed(finding, brief);
    render(<Surfaces inView="brief" />);
    const toggle = within(card()).getByTestId("card-details-toggle");
    const details = within(card()).getByTestId("card-details");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.getAttribute("aria-controls")).toBe(details.id);
    expect(details).toHaveAttribute("hidden");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(details).not.toHaveAttribute("hidden");
    expect(details).toHaveTextContent("REVIEW · Worker-stop notice");
    expect(details).toHaveTextContent("Why: Approval required before this work proceeds");
    expect(details).toHaveTextContent("After: Approve → the brief's 3 tasks can proceed");
  });
});

describe("#430 — focus handoff after an explicit open", () => {
  const pane = (id: string) => {
    const el = document.createElement("div");
    el.setAttribute("data-dp-pane", "");
    el.setAttribute("data-artifact-id", id);
    el.innerHTML = `<h2>${id} heading</h2>`;
    return el;
  };
  beforeEach(() => { seed(art({ id: "x" }), art({ id: "y" })); });
  afterEach(() => { document.body.innerHTML = ""; });
  const settle = () => new Promise((r) => setTimeout(r, 100));

  it("lands on the heading once the pane appears", async () => {
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    document.body.append(pane("x"));
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("x heading"));
  });

  it("is abandoned when a newer selection happens first", async () => {
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    act(() => useArtifactStore.getState().openArtifact("y"));
    document.body.append(pane("x"));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("is abandoned when the user moves focus first", async () => {
    const other = document.createElement("button");
    document.body.append(other);
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    other.focus();
    document.body.append(pane("x"));
    await settle();
    expect(document.activeElement).toBe(other);
  });

  it("Sol #832 — is bound to the navigation epoch: re-opening the same id abandons the first handoff", async () => {
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    act(() => useArtifactStore.getState().openArtifact("x")); // a newer navigation, same id
    document.body.append(pane("x"));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("Sol #832 — when the pane never becomes focusable, focus falls back (here, to the strip)", async () => {
    seed(art({ id: "x" }), art({ id: "y" }), art({ id: "z" }));
    render(<Surfaces />);
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    await vi.waitFor(() => expect(document.activeElement).toBe(strip()), { timeout: 3500 });
  });

  it("Sol #832 — a matching pane mounted under a hidden wrapper is not a landing: the handoff waits, then lands once it shows", async () => {
    act(() => useArtifactStore.getState().openArtifact("x"));
    const wrapper = document.createElement("div");
    wrapper.hidden = true;
    wrapper.append(pane("x"));
    document.body.append(wrapper);
    focusOpenedArtifact("x");
    await settle();
    expect(document.activeElement).toBe(document.body);
    wrapper.hidden = false;
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("x heading"));
  });

  it("Sol #832 — a pane that stays display:none falls back at the deadline (here, to the strip)", async () => {
    seed(art({ id: "x" }), art({ id: "y" }), art({ id: "z" }));
    render(<Surfaces />);
    const wrapper = document.createElement("div");
    wrapper.style.display = "none";
    wrapper.append(pane("x"));
    document.body.append(wrapper);
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    await vi.waitFor(() => expect(document.activeElement).toBe(strip()), { timeout: 3500 });
  });

  it("is abandoned on a key press", async () => {
    act(() => useArtifactStore.getState().openArtifact("x"));
    focusOpenedArtifact("x");
    fireEvent.keyDown(window, { key: "j" });
    document.body.append(pane("x"));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("#430 — terminal holds", () => {
  const finding = art({ id: "f_old", type: "research", title: "Old finding", createdAt: "2026-01-01T00:00:00.000Z" });
  const terminalAsk = { id: "b1", at: "2026-01-05T00:00:00.000Z", source: "session", concept: "migrations", via: "concept", lane: "hook", decision: "ask", targetPath: "db/m.sql" };
  const HELD_LINE = 'HELD IN TERMINAL "migrations": Claude Code asked about db/m.sql · Claude Code asked in the terminal — answer it there; nothing here releases it · Answer in the terminal — approving here does not release it';

  it("a terminal-held hook `ask` leads over an older finding; the finding stays in the queue; the count is drafts only", async () => {
    seed(finding, art({ id: "other", status: "approved", title: "Done" }));
    usePreflightBlockStore.setState({ blocks: [terminalAsk], lastSeenAt: null } as any);
    render(<Surfaces />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).toBe(HELD_LINE);
    expect(card()).toHaveAttribute("data-lead-state", "held");
    expect(within(card()).queryByRole("button", { name: /open next item/i })).not.toBeInTheDocument();
    expect(within(strip()).getByTestId("pending-count")).toHaveTextContent("1 waiting");
    const list = await openWaiting();
    expect(rowTitles(list)).toEqual(["Old finding"]);
  });

  it.each([1, 2, 3, 4, 5].flatMap((count) => [false, true].map((held) => ({ count, held }))))(
    "canonical queue order with $count drafts and held lead=$held",
    async ({ count, held }) => {
      const ordered = [
        art({ id: "d_first", type: "decision", title: "First decision", createdAt: "2026-01-02T00:00:00.000Z" }),
        art({ id: "plan", type: "plan", title: "Next plan", createdAt: "2026-01-03T00:00:00.000Z" }),
        art({ id: "d_last", type: "decision", title: "Last decision", createdAt: "2026-01-04T00:00:00.000Z" }),
        art({ id: "f_first", title: "Older finding", createdAt: "2026-01-01T00:00:00.000Z" }),
        art({ id: "f_last", title: "Later finding", createdAt: "2026-01-05T00:00:00.000Z" }),
      ].slice(0, count);
      // Reverse input to expose drift after the lead, not only lead ranking.
      seed(...[...ordered].reverse());
      if (held) usePreflightBlockStore.setState({ blocks: [{ ...terminalAsk, at: "2025-01-01T00:00:00.000Z" }] } as any);
      render(<Surfaces />);
      expect(within(strip()).getByTestId("pending-count")).toHaveTextContent(`${count} waiting`);
      expect(screen.getByTestId("pending-next")).toHaveTextContent(held ? "HELD IN TERMINAL" : ordered[0]!.title);
      const rest = (held ? ordered : ordered.slice(1)).map((a) => a.title);
      if (!rest.length) {
        expect(screen.queryByTestId("waiting-disclosure")).not.toBeInTheDocument();
        return;
      }
      expect(screen.getByTestId("waiting-disclosure")).toHaveTextContent(`${rest.length} more waiting`);
      const list = await openWaiting();
      expect(rowTitles(list)).toEqual(rest);
    },
  );

  it("a terminal-held lead with ZERO artifacts: the card is a named focusable group; the strip has only Gate log", () => {
    seed();
    usePreflightBlockStore.setState({ blocks: [terminalAsk], lastSeenAt: null } as any);
    render(<Surfaces />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).toBe(HELD_LINE);
    expect(screen.queryByTestId("pending-count")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dismiss/i })).not.toBeInTheDocument();
    const group = screen.getByRole("group", { name: /answer in the terminal — approving here does not release it/i });
    expect(group).toBe(card());
    expect(group).toHaveAttribute("tabindex", "0");
    expect(within(strip()).getByRole("button", { name: "Open the gate log at this hold" })).toHaveTextContent("Gate log");
  });

  it("a terminal-held lead is not suppressed by a selected sole draft (artifact-only step-down)", () => {
    seed(finding);
    act(() => { useArtifactStore.getState().selectArtifact("f_old"); });
    usePreflightBlockStore.setState({ blocks: [terminalAsk], lastSeenAt: null } as any);
    const { rerender } = render(<Surfaces inView="f_old" />);
    expect(screen.getByTestId("pending-next").getAttribute("data-next-copy")).toBe(HELD_LINE);
    act(() => usePreflightBlockStore.setState({ blocks: [], lastSeenAt: null } as any));
    rerender(<Surfaces inView="f_old" />);
    expect(screen.queryByRole("region", { name: "Waiting for you" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("next-action-card")).not.toBeInTheDocument();
  });
});

describe("#430 — NeedsYouAnnouncer", () => {
  const terminalAsk = { id: "b1", at: "2026-01-05T00:00:00.000Z", source: "session", concept: "migrations", via: "concept", lane: "hook", decision: "ask", targetPath: "db/m.sql" };
  const region = () => screen.getByTestId("needs-you-announcer");
  const f = art({ id: "f", title: "Old finding" });
  const d = decision("d1", "Pick a store", { createdAt: "2026-01-03T00:00:00.000Z" });

  it("is one stable polite status region, silent at load", () => {
    seed(f, d);
    render(<NeedsYouAnnouncer />);
    expect(region()).toHaveAttribute("role", "status");
    expect(region()).toHaveAttribute("aria-live", "polite");
    expect(region()).toHaveAttribute("aria-atomic", "true");
    expect(region()).toBeEmptyDOMElement();
  });

  it("announces a NEW lead once; selection changes do not re-announce", () => {
    seed(f);
    render(<NeedsYouAnnouncer />);
    act(() => { seed(f, d); });
    expect(region()).toHaveTextContent("Needs you: Pick a store");
    const node = region();
    act(() => { useArtifactStore.getState().selectArtifact("f"); });
    act(() => { useArtifactStore.getState().selectArtifact("d1"); });
    expect(region()).toBe(node);
    expect(region()).toHaveTextContent("Needs you: Pick a store");
  });

  it("announces a new terminal hold as held", () => {
    seed(f);
    render(<NeedsYouAnnouncer />);
    act(() => usePreflightBlockStore.setState({ blocks: [terminalAsk], lastSeenAt: null } as any));
    expect(region()).toHaveTextContent(/^Held in terminal: /);
  });

  it("announces the next lead when the previous one is answered, but never one it already announced", () => {
    seed(f, d);
    render(<NeedsYouAnnouncer />);
    act(() => { seed(f); }); // the decision goes; the finding now leads → announced
    expect(region()).toHaveTextContent("Needs you: Old finding");
    act(() => { seed(f, d); }); // the decision arrives again and leads → announced
    expect(region()).toHaveTextContent("Needs you: Pick a store");
    act(() => { seed(f); }); // the finding leads again: already announced → silent
    expect(region()).toHaveTextContent("Needs you: Pick a store");
  });

  it("Sol #832 — an empty owner filter → All with unchanged work announces nothing", () => {
    useConnectionStore.setState({ activeSessions: [{ sessionId: "s1", live: true }, { sessionId: "s2", live: true }] } as any);
    useArtifactStore.setState({ artifacts: [{ ...decision("x", "Theirs"), sessionId: "s2" }], selectedArtifactId: null, agentFilter: "s1" } as any);
    render(<><NeedsYouAnnouncer /><NextActionCard /></>);
    expect(screen.queryByTestId("next-action-card")).not.toBeInTheDocument(); // nothing leads the empty scope
    act(() => { useArtifactStore.setState({ agentFilter: "all" } as any); });
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Theirs");
    expect(region()).toBeEmptyDOMElement();
  });

  it("Sol #832 — a lead exposed by a silent filter switch is still announced once when it is really promoted", () => {
    useConnectionStore.setState({ activeSessions: [{ sessionId: "s1", live: true }, { sessionId: "s2", live: true }] } as any);
    const g = { ...decision("g", "Global lead"), sessionId: "s1" };
    const x = { ...art({ id: "x", title: "Exposed", createdAt: "2026-01-02T00:00:00.000Z" }), sessionId: "s2" };
    useArtifactStore.setState({ artifacts: [g, x], selectedArtifactId: null, agentFilter: "all" } as any);
    render(<><NeedsYouAnnouncer /><NextActionCard /></>);
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Global lead");
    act(() => { useArtifactStore.setState({ agentFilter: "s2" } as any); });
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Exposed");
    act(() => { useArtifactStore.setState({ agentFilter: "all" } as any); });
    expect(region()).toBeEmptyDOMElement();
    act(() => { useArtifactStore.setState({ artifacts: [x] } as any); }); // the global lead resolves; X is promoted
    expect(region()).toHaveTextContent("Needs you: Exposed");
    act(() => { useArtifactStore.setState({ artifacts: [{ ...x }] } as any); });
    expect(region()).toHaveTextContent("Needs you: Exposed");
  });

  it("Sol B4 — announces the card's (filter-scoped) lead: a new item that leads only another agent is silent; filter changes are silent", () => {
    useConnectionStore.setState({ activeSessions: [{ sessionId: "s1", live: true }, { sessionId: "s2", live: true }] } as any);
    const mine = art({ id: "m1", title: "Mine", sessionId: "s1" });
    seed(mine);
    act(() => { useArtifactStore.setState({ agentFilter: "s1" } as any); });
    render(<><NeedsYouAnnouncer /><NextActionCard /></>);
    // A blocking decision arrives in s2: it would lead globally, not the s1 card.
    act(() => { useArtifactStore.setState({ artifacts: [{ ...mine }, { ...decision("x", "Theirs", { createdAt: "2026-01-04T00:00:00.000Z" }), sessionId: "s2" }] } as any); });
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Mine");
    expect(region()).toBeEmptyDOMElement();
    // Switching the filter changes the card's lead, but nothing new arrived.
    act(() => { useArtifactStore.setState({ agentFilter: "all" } as any); });
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Theirs");
    expect(region()).toBeEmptyDOMElement();
  });

  it("Sol B4 — two consecutive leads with the same title both change the region's text", () => {
    const one = decision("t1", "Same title", { createdAt: "2026-01-03T00:00:00.000Z" });
    const two = decision("t2", "Same title", { createdAt: "2026-01-04T00:00:00.000Z" });
    seed(f);
    render(<NeedsYouAnnouncer />);
    act(() => { seed(f, one); });
    const first = region().textContent;
    expect(first).toContain("Needs you: Same title");
    act(() => { seed(f, two); }); // t1 answered, t2 arrives and leads
    expect(region().textContent).toContain("Needs you: Same title");
    expect(region().textContent).not.toBe(first);
  });

  it("waits for hydration of the CURRENT binding", () => {
    useConnectionStore.setState({ hydrated: true, hydratedBinding: "other@/elsewhere", projectRoot: "/p" } as any);
    seed(f);
    render(<NeedsYouAnnouncer />);
    act(() => { seed(f, d); }); // not yet hydrated for this binding → baseline only
    expect(region()).toBeEmptyDOMElement();
    act(() => useConnectionStore.setState({ hydratedBinding: "s1@/p" } as any)); // seeds; silent
    expect(region()).toBeEmptyDOMElement();
    act(() => { seed(f, d, decision("d2", "Later", { createdAt: "2026-01-04T00:00:00.000Z" })); seed(f, decision("d2", "Later", { createdAt: "2026-01-04T00:00:00.000Z" })); });
    expect(region()).toHaveTextContent("Needs you: Later");
  });

  it.each([
    ["replay", { active: true, exiting: false }],
    ["replay-exit recovery", { active: false, exiting: true }],
  ])("is silent in %s, and re-seeds silently afterwards", (_name, replay) => {
    seed(f);
    render(<NeedsYouAnnouncer />);
    act(() => useReplayStore.setState(replay as any));
    act(() => { seed(f, d); });
    expect(region()).toBeEmptyDOMElement();
    act(() => useReplayStore.setState({ active: false, exiting: false } as any));
    expect(region()).toBeEmptyDOMElement();
  });

  it("disclosure toggles do not announce", async () => {
    seed(...[0, 1, 2].map((i) => decision(`d${i}`, `draft ${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })));
    render(<><NeedsYouAnnouncer /><Surfaces /></>);
    await openWaiting();
    await userEvent.click(within(card()).getByTestId("card-details-toggle"));
    expect(region()).toBeEmptyDOMElement();
  });
});

describe("#430 — TurnIndicator beside the card", () => {
  it("with agentStateOnly it stays mounted (agent-state status region) and drops 'Your turn'", () => {
    seed(decision("d0", "Pick a store"), decision("d1", "Another", { createdAt: "2026-01-02T00:00:00.000Z" }));
    const { rerender } = render(<TurnIndicator pendingBannerVisible agentStateOnly={false} />);
    expect(screen.getByRole("button", { name: /Your turn/ })).toBeInTheDocument();
    rerender(<TurnIndicator pendingBannerVisible agentStateOnly />);
    expect(screen.queryByRole("button", { name: /Your turn/ })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });
});
