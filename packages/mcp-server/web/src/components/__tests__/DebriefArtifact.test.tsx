import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DebriefArtifact } from "../artifacts/DebriefArtifact";
import { changesetArtifact, debriefArtifact, planArtifact } from "@deeppairing/shared/__fixtures__/artifacts";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";

// The verb triad (ArtifactStatusActions) only renders its full Approve /
// Request changes / Reject row when the user is at the artifact's end. Stub
// IntersectionObserver to report the sentinel as intersecting so the full
// panel mounts deterministically in jsdom/happy-dom.
function stubIO(isIntersecting: boolean) {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      cb: any;
      constructor(cb: any) { this.cb = cb; }
      observe() { this.cb([{ isIntersecting }]); }
      disconnect() {}
      unobserve() {}
    } as any,
  );
}

/** Read the JSON body of the most recent POST to /api/comments. */
function lastCommentPost(): any {
  const calls = (globalThis.fetch as any).mock.calls.filter(([u]: any[]) =>
    String(u).includes("/api/comments"),
  );
  const [, init] = calls[calls.length - 1];
  return JSON.parse(init.body);
}

beforeEach(() => {
  // The shared DOM harness resets the bridge sessionHeaders reads.
  vi.stubGlobal("__dpConnectionStore", { getState: useConnectionStore.getState });
  const previous = useConnectionStore.getState().sessionId;
  useConnectionStore.setState({ sessionId: debriefArtifact.sessionId });
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(debriefArtifact);
  stubIO(true);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ comment: null }) }),
  );
  return () => useConnectionStore.setState({ sessionId: previous });
});
afterEach(() => vi.unstubAllGlobals());

describe("DebriefArtifact — renders every block", () => {
  it("renders summary, a section (concept + evidence), decisionsMade, needsYourEyes, and deferred", async () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);

    // Summary narrative.
    expect(screen.getByText(/moved the sliding-window session-TTL refresh/i)).toBeInTheDocument();
    // S2 (round-14) — deep-by-default: "The walk" now renders EXPANDED, so its
    // sections are on screen with no click (the O2 toggle still collapses it — see
    // the progressive-disclosure describe below).
    // Section title + body.
    expect(screen.getByText("Centralized the TTL refresh in middleware")).toBeInTheDocument();
    // Concept (ConceptBadge) — the learning lever.
    expect(screen.getByText("sliding-window expiration")).toBeInTheDocument();
    // Evidence (reused Research renderer) — the file:line header.
    expect(screen.getByText(/auth\/middleware\.ts:26-30/)).toBeInTheDocument();
    // decisionsMade accountability block.
    expect(screen.getByText(/Return 401 and clear the cookie/i)).toBeInTheDocument();
    expect(screen.getByTestId("debrief-decision")).toBeInTheDocument();
    // needsYourEyes prioritized list.
    expect(screen.getByText(/The expiry check in the middleware diff/i)).toBeInTheDocument();
    expect(screen.getByTestId("debrief-needs-eyes")).toBeInTheDocument();
    // deferred list.
    expect(screen.getByText("Refresh-token rotation")).toBeInTheDocument();
    expect(screen.getByTestId("debrief-deferred")).toBeInTheDocument();
    // #190 — openQuestions render via the shared OpenQuestionSection (agent's
    // questions FOR the human, answered on the questionIndex lane).
    expect(screen.getByTestId("debrief-open-questions")).toBeInTheDocument();
    expect(screen.getByText(/survive a server restart/i)).toBeInTheDocument();
  });

  it("offers optional Got it while preserving Request changes / Reject", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // Pre-fix (no ArtifactStatusActions dropped in) these would be absent.
    expect(screen.getByRole("button", { name: /^got it$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /request changes/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^reject$/i })).toBeInTheDocument();
  });
});

describe("DebriefArtifact — drill-in evidence references", () => {
  it("opens the cited changeset even after a successor supersedes it", async () => {
    const original = { ...changesetArtifact, title: "Cited implementation", status: "superseded" as const, version: 1, parentId: null };
    const successor = { ...changesetArtifact, id: "changeset-v2", title: "Current implementation", parentId: original.id, version: 2 };
    useArtifactStore.setState({ artifacts: [debriefArtifact, original, successor] });
    render(<DebriefArtifact artifact={debriefArtifact} />);

    const walkLinks = screen.getAllByRole("button", { name: /^Cited implementation · v1 \(superseded\)$/ });
    const eyesLink = screen.getByRole("button", { name: /^Open to review.*Cited implementation · v1 \(superseded\)$/ });
    expect(walkLinks).toHaveLength(2);
    for (const link of [...walkLinks, eyesLink]) {
      await userEvent.click(link);
      expect(useArtifactStore.getState()).toMatchObject({
        selectedArtifactId: original.id,
        exactNavigationId: original.id,
      });
      act(() => useArtifactStore.getState().openArtifactExact(debriefArtifact.id));
    }
  });

  it.each([
    { label: "missing", targets: [], reason: "artifact unavailable in this session" },
    { label: "sibling only", targets: [{ ...changesetArtifact, sessionId: "sibling" }], reason: "artifact unavailable in this session" },
    { label: "duplicate in this session", targets: [changesetArtifact, { ...changesetArtifact, title: "Duplicate" }], reason: "artifact ID is ambiguous" },
    { label: "duplicate across sessions", targets: [changesetArtifact, { ...changesetArtifact, sessionId: "sibling" }], reason: "artifact ID is ambiguous" },
  ])("keeps the raw citation and withholds any drill-in when $label", ({ targets, reason }) => {
    useArtifactStore.setState({ artifacts: [debriefArtifact, ...targets] });
    render(<DebriefArtifact artifact={debriefArtifact} />);
    expect(screen.queryByTestId("debrief-artifact-ref")).not.toBeInTheDocument();
    const references = screen.getAllByTestId("debrief-artifact-ref-unavailable");
    expect(references).toHaveLength(3);
    for (const reference of references) expect(reference).toHaveTextContent(`${changesetArtifact.id} (${reason})`);
  });

  it("requires a changeset for a changeset citation while keeping an untyped reference to that artifact usable", async () => {
    useArtifactStore.getState().addArtifact({ ...changesetArtifact, type: "page", title: "Cited page" });
    render(<DebriefArtifact artifact={debriefArtifact} />);
    expect(screen.getByTestId("debrief-artifact-ref-unavailable")).toHaveTextContent(
      `${changesetArtifact.id} (expected a changeset)`,
    );
    expect(screen.getAllByTestId("debrief-artifact-ref")).toHaveLength(2);
    const link = within(screen.getByTestId("debrief-needs-eyes")).getByTestId("debrief-artifact-ref");
    expect(link).toHaveTextContent("Open to review → Cited page");
    await userEvent.click(link);
    expect(useArtifactStore.getState().selectedArtifactId).toBe(changesetArtifact.id);
  });

  it("keeps the citation readable before its replay point and opens it exactly once available", async () => {
    const before = useReplayStore.getState();
    const target = { ...changesetArtifact, status: "approved" as const, createdAt: "2026-06-01T12:00:00.000Z" };
    useArtifactStore.getState().addArtifact(target);
    useReplayStore.setState({ active: true, cursor: "2026-06-01T11:00:00.000Z" });
    try {
      render(<DebriefArtifact artifact={debriefArtifact} />);
      expect(screen.queryByTestId("debrief-artifact-ref")).not.toBeInTheDocument();
      expect(screen.getAllByTestId("debrief-artifact-ref-unavailable")[0]).toHaveTextContent("artifact appears later in replay");

      act(() => useReplayStore.setState({ cursor: target.createdAt }));
      const link = screen.getByRole("button", { name: /Open to review/i });
      expect(link).toHaveTextContent(`v${target.version}`);
      expect(link).not.toHaveTextContent("approved");
      expect(link.title).not.toContain("approved");
      await userEvent.click(link);
      expect(useArtifactStore.getState()).toMatchObject({ selectedArtifactId: target.id, exactNavigationId: target.id });
    } finally {
      act(() => useReplayStore.setState({ active: before.active, cursor: before.cursor }));
    }
  });

  it("keeps sibling evidence readable without sending its explanation to the bound agent", () => {
    useArtifactStore.getState().addArtifact(changesetArtifact);
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const ask = screen.getByTestId("walk-me-through-needs-eyes");
    act(() => {
      useConnectionStore.setState({ sessionId: "different-session" });
      // Simulate an already-dispatched click before React commits the switch.
      ask.click();
    });
    expect(screen.queryByTestId("walk-me-through-needs-eyes")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Open to review/i })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/requests"))).toBe(false);
  });

  it.each([
    {
      label: "the exact cited artifact",
      targetSession: debriefArtifact.sessionId,
      scope: { artifactId: changesetArtifact.id, sourceArtifactId: debriefArtifact.id, itemRef: "debrief:needs-your-eyes:0" },
      text: `the linked artifact ${changesetArtifact.id}`,
    },
    {
      label: "the debrief item when its citation is unavailable",
      targetSession: "sibling",
      scope: { artifactId: debriefArtifact.id, itemRef: "debrief:needs-your-eyes:0" },
      text: `cites ${changesetArtifact.id} (artifact unavailable in this session)`,
    },
  ])("scopes Explain this to $label", async ({ targetSession, scope, text }) => {
    useArtifactStore.getState().addArtifact({ ...changesetArtifact, sessionId: targetSession });
    render(<DebriefArtifact artifact={debriefArtifact} />);
    await userEvent.click(screen.getByTestId("walk-me-through-needs-eyes"));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/requests"), expect.objectContaining({ method: "POST" })));
    const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/api/requests"))!;
    const request = JSON.parse(String(init?.body));
    expect(init?.headers).toMatchObject({ "X-Session-Id": debriefArtifact.sessionId });
    expect(request.scope).toEqual(scope);
    expect(request.text).toContain(text);
    if (targetSession === "sibling") expect(request.text).not.toContain("the linked artifact");
  });
});

describe("DebriefArtifact — plan steps and matching file paths", () => {
  const disclosureLabel = "Plan steps and matching file paths";
  const sectionTitle = "Session TTL implementation";
  const citedPlan = {
    ...planArtifact,
    status: "superseded" as const,
    content: {
      ...planArtifact.content,
      steps: [
        { description: "Move TTL refresh into middleware", reasoning: "Share the refresh", files: ["auth/middleware.ts", "archive/middleware.ts"] },
        { description: "Update the session type", reasoning: "Store expiry", files: [{ filePath: "auth/session.ts" }, { filePath: "./auth/session.ts" }] },
        {
          description: "Review refresh behavior", reasoning: "Check the session flow",
          preview: { filePath: "auth/session.ts", before: "", after: "" },
          status: "done", statusNote: "Agent progress note",
        },
      ],
    },
  };
  const newerPlan = {
    ...planArtifact,
    id: "plan-v2",
    parentId: citedPlan.id,
    version: 2,
    content: { ...planArtifact.content, steps: [{ description: "Replacement plan step", reasoning: "Changed approach" }] },
  };

  const debriefWithReferences = (artifactRefs: string[]) => ({
    ...debriefArtifact,
    content: {
      ...debriefArtifact.content,
      sections: [{ title: sectionTitle, body: "Refresh the session on each authenticated request.", changesetRef: changesetArtifact.id, artifactRefs }],
    },
  });

  it("shows the exact cited steps and pairs each explicit path with its changeset membership", async () => {
    const debrief = debriefWithReferences([citedPlan.id, changesetArtifact.id, citedPlan.id]);
    useArtifactStore.setState({ artifacts: [debrief, changesetArtifact, citedPlan, newerPlan] });
    render(<DebriefArtifact artifact={debrief} />);

    const section = screen.getByText(sectionTitle).closest("section")!;
    const summary = within(section).getByText(disclosureLabel, { selector: "summary" });
    const details = summary.closest("details")!;
    const planLink = within(section).getByRole("button", { name: /Auth Refactoring Plan · v1/ });
    expect(planLink.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details).not.toHaveAttribute("open");
    await userEvent.click(summary);
    expect(details).toHaveAttribute("open");

    const stepDetails = within(details);
    for (const { description } of citedPlan.content.steps) {
      expect(stepDetails.getByText(description)).toBeInTheDocument();
    }
    for (const [path, label] of [
      ["auth/middleware.ts", "In changeset"],
      ["archive/middleware.ts", "Not listed in changeset"],
      ["auth/session.ts", "In changeset"],
      ["./auth/session.ts", "Not listed in changeset"],
    ] as const) {
      const file = stepDetails.getByText(path);
      expect(within(file.parentElement!).getByText(label)).toBeInTheDocument();
    }
    expect(details).toHaveTextContent(/Review refresh behavior\s*No files named/);
    expect(details).not.toHaveTextContent(/Replacement plan step|Agent progress note|\bdone\b/i);
  });

  it.each([
    { label: "no cited plan is available", planRefs: [citedPlan.id], targets: [changesetArtifact, newerPlan] },
    { label: "the plan belongs to a sibling session", planRefs: [citedPlan.id], targets: [changesetArtifact, { ...citedPlan, sessionId: "sibling" }] },
    { label: "the plan ID resolves ambiguously", planRefs: [citedPlan.id], targets: [changesetArtifact, citedPlan, { ...citedPlan, sessionId: "sibling" }] },
    { label: "two plans are cited", planRefs: [citedPlan.id, newerPlan.id], targets: [changesetArtifact, citedPlan, newerPlan] },
    { label: "the changeset is unavailable", planRefs: [citedPlan.id], targets: [citedPlan] },
  ])("withholds the disclosure when $label", ({ planRefs, targets }) => {
    const debrief = debriefWithReferences(planRefs);
    useArtifactStore.setState({ artifacts: [debrief, ...targets] });
    render(<DebriefArtifact artifact={debrief} />);

    expect(screen.queryByText(disclosureLabel)).not.toBeInTheDocument();
  });

  it("only offers the disclosure once both exact citations are available in replay", () => {
    const { active, cursor } = useReplayStore.getState();
    const changeset = { ...changesetArtifact, createdAt: "2026-06-01T11:00:00.000Z" };
    const plan = { ...citedPlan, createdAt: "2026-06-01T12:00:00.000Z" };
    const debrief = debriefWithReferences([plan.id]);
    useArtifactStore.setState({ artifacts: [debrief, changeset, plan] });
    useReplayStore.setState({ active: true, cursor: changeset.createdAt });
    try {
      render(<DebriefArtifact artifact={debrief} />);
      expect(screen.queryByText(disclosureLabel)).not.toBeInTheDocument();

      act(() => useReplayStore.setState({ cursor: plan.createdAt }));
      expect(screen.getByText(disclosureLabel)).toBeInTheDocument();

      act(() => useReplayStore.setState({ cursor: changeset.createdAt }));
      expect(screen.queryByText(disclosureLabel)).not.toBeInTheDocument();
    } finally {
      act(() => useReplayStore.setState({ active, cursor }));
    }
  });
});

describe("DebriefArtifact — ask-anything thread", () => {
  it("posts a question with intent 'question' (the question-priority lane)", async () => {
    const user = userEvent.setup();
    render(<DebriefArtifact artifact={debriefArtifact} />);

    const composer = screen.getByLabelText("Comment on this debrief");
    await user.type(composer, "Any perf concern under load?");
    // The secondary "Ask" submit is what carries intent:"question". The debrief
    // also renders openQuestions (each via OpenQuestionSection, which has its own
    // "Ask" button that stays DISABLED while its composer is empty) — so target
    // the ENABLED Ask, which is the ask-anything thread's after we typed.
    const askButtons = screen.getAllByRole("button", { name: "Ask" });
    const enabledAsk = askButtons.find((b) => !(b as HTMLButtonElement).disabled)!;
    await user.click(enabledAsk);

    await waitFor(() => {
      const body = lastCommentPost();
      // Pre-fix (thread without secondarySubmitLabel="Ask") no intent would ride
      // along and the question lane would never light up.
      expect(body.intent).toBe("question");
      expect(body.target.artifactId).toBe("art_debrief_001");
      expect(body.target.sectionId).toBeUndefined();
    });
  });
});

describe("DebriefArtifact — grain comments", () => {
  it("a block comment carries the debrief:<key> sectionId grain", async () => {
    const user = userEvent.setup();
    render(<DebriefArtifact artifact={debriefArtifact} />);

    // Open the summary block's grain composer.
    await user.click(screen.getByRole("button", { name: "Comment on What we built" }));
    const composer = screen.getByLabelText("Comment on What we built");
    await user.type(composer, "Exactly the choke point I wanted.");
    // Scope to the block's own composer — the ask-anything thread also has a
    // "Comment" submit, so the query would be ambiguous unscoped.
    const block = composer.closest("div.rounded-lg") as HTMLElement;
    await user.click(within(block).getByRole("button", { name: "Comment" }));

    await waitFor(() => {
      const body = lastCommentPost();
      // Pre-fix (target without the sectionId grain) the server delivery layer
      // couldn't anchor the comment to the summary block.
      expect(body.target.sectionId).toBe("debrief:summary");
    });
  });

  it("#193 E2 — a per-item needs-your-eyes comment carries `debrief:needs-your-eyes:<i>`", async () => {
    const user = userEvent.setup();
    render(<DebriefArtifact artifact={debriefArtifact} />);

    // The needsYourEyes item's own grain affordance (label = the item's `what`).
    const item = screen.getByTestId("debrief-needs-eyes");
    await user.click(within(item).getByRole("button", { name: /Comment on/i }));
    const composer = within(item).getByLabelText(/Comment on/i);
    await user.type(composer, "checked — looks right");
    await user.click(within(item).getByRole("button", { name: "Comment" }));

    await waitFor(() => {
      const body = lastCommentPost();
      expect(body.target.sectionId).toBe("debrief:needs-your-eyes:0");
    });
  });
});

describe("DebriefArtifact — #207 (I2) write-axis lock", () => {
  const retracted = { ...debriefArtifact, status: "retracted" as const };
  const approved = { ...debriefArtifact, status: "approved" as const };

  it("RETRACTED: withholds EVERY composer — ask-anything, per-block grain, per-item grain, open-questions", async () => {
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(retracted);
    render(<DebriefArtifact artifact={retracted} />);
    // S2 — the walk is EXPANDED by default, so the section grain-affordance count
    // below is measured with the sections in the DOM without a click — a retracted
    // walk still renders its sections read-only (no grain composers), the point.

    // Ask-anything composer gone (its labelled textarea is withheld read-only).
    expect(screen.queryByLabelText("Comment on this debrief")).not.toBeInTheDocument();
    // The per-block grain toggle ("💬 Comment") is pulled — no grain-affordance
    // buttons anywhere (summary, walk, decisions, deferred, needs-your-eyes).
    expect(screen.queryByRole("button", { name: "Comment on What we built" })).not.toBeInTheDocument();
    expect(document.querySelectorAll("[data-grain-affordance]").length).toBe(0);
    // Open-questions composer withheld (no Answer/Ask buttons on any question).
    expect(screen.queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    // …but the narrative history stays readable.
    expect(screen.getByText(/moved the sliding-window session-TTL refresh/i)).toBeInTheDocument();
    expect(screen.getByText("Centralized the TTL refresh in middleware")).toBeInTheDocument();
    // The invitation copy no longer promises an answer.
    expect(screen.getByText(/this debrief is read-only/i)).toBeInTheDocument();
  });

  it("RETRACTED: a prior grain thread stays readable (history preserved, composer gone)", () => {
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(retracted);
    useArtifactStore.setState({
      comments: {
        [retracted.id]: [
          {
            id: "gc1",
            sessionId: "s",
            author: "human",
            content: "PRIOR-GRAIN-NOTE",
            createdAt: "2026-01-01T00:00:00.000Z",
            parentCommentId: null,
            target: { artifactId: retracted.id, sectionId: "debrief:summary" },
          } as any,
        ],
      },
    } as any);
    render(<DebriefArtifact artifact={retracted} />);

    // The posted grain comment renders (read-only thread)…
    expect(screen.getByText("PRIOR-GRAIN-NOTE")).toBeInTheDocument();
    // …with no composer for it (the summary block's grain toggle is gone).
    expect(screen.queryByRole("button", { name: "Comment on What we built" })).not.toBeInTheDocument();
  });

  it("APPROVED stays LATE-COMMENTABLE (the #187 follow-up lane) — composers STILL LIVE", () => {
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(approved);
    render(<DebriefArtifact artifact={approved} />);

    // The regression that matters most: an approved debrief keeps its composers.
    expect(screen.getByLabelText("Comment on this debrief")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Comment on What we built" })).toBeInTheDocument();
    // Open-questions answer composer present too.
    expect(screen.getAllByRole("button", { name: "Answer" }).length).toBeGreaterThan(0);
  });
});

describe("DebriefArtifact — #193 E2 lifecycle", () => {
  it("S2 — comprehension-first DOM order: summary → walk → decisions → needs-your-eyes", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // The round-14 flip: a reader understanding-to-learn gets story → deep walk →
    // the calls I made → then the action layer, NOT an action queue first.
    const summary = screen.getByText("What we built");
    const walkToggle = screen.getByTestId("debrief-walk-toggle");
    const decisions = screen.getByText("Calls I made on my own");
    const eyes = screen.getByText("Needs your eyes");
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(summary.compareDocumentPosition(walkToggle) & FOLLOWING).toBeTruthy();
    expect(walkToggle.compareDocumentPosition(decisions) & FOLLOWING).toBeTruthy();
    expect(decisions.compareDocumentPosition(eyes) & FOLLOWING).toBeTruthy();
  });

  it("S2 — diagrams sit between the summary and the walk (story → picture → deep walk)", () => {
    const withVisual = {
      ...debriefArtifact,
      content: {
        ...(debriefArtifact.content as Record<string, unknown>),
        visuals: [{ id: "v1", kind: "mermaid", title: "The shape", spec: "flowchart LR\n a-->b" }],
      },
    };
    render(<DebriefArtifact artifact={withVisual} />);
    const summary = screen.getByText("What we built");
    const visuals = screen.getByText(/^Visuals \(1\)$/);
    const walkToggle = screen.getByTestId("debrief-walk-toggle");
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(summary.compareDocumentPosition(visuals) & FOLLOWING).toBeTruthy();
    expect(visuals.compareDocumentPosition(walkToggle) & FOLLOWING).toBeTruthy();
  });

  it("S2 — the act-flow stays served: a top jump-pill targets the needs-your-eyes section", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const jump = screen.getByTestId("debrief-needs-eyes-jump");
    // The pill sits at the TOP (before the summary), so a reader reviewing-to-act
    // reaches the relocated action layer in one click.
    const summary = screen.getByText("What we built");
    expect(jump.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It jumps to the needs-your-eyes SECTION (which carries that id), so the
    // relocated lane is genuinely reachable, not just present.
    const eyesHeading = screen.getByText("Needs your eyes");
    const section = eyesHeading.closest("section")!;
    expect(section.id).toBe("debrief-needs-your-eyes-section");
    expect(jump).toHaveAttribute("aria-label", expect.stringMatching(/need your eyes/i));
  });

  it("Reject is de-fanged — one step, no 'name the pattern' field, no concept sent", async () => {
    const user = userEvent.setup();
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // A rejected debrief means "redo the digest", not a remembered rule.
    // The verdict textarea (ArtifactStatusActions) — type the redo reason there.
    const verdictBox = screen.getByPlaceholderText(/respond to the agent/i);
    await user.type(verdictBox, "please redo the summary — too terse");
    await user.click(screen.getByRole("button", { name: /^reject$/i }));

    // No cross-project ledger prompt appears…
    expect(screen.queryByLabelText(/what pattern are you rejecting/i)).not.toBeInTheDocument();
    // …and the status POST is a plain reject with NO concept.
    await waitFor(() => {
      const statusCall = (globalThis.fetch as any).mock.calls.find(([u]: any[]) =>
        String(u).includes("/api/artifacts/art_debrief_001/status"),
      );
      expect(statusCall).toBeTruthy();
      expect(statusCall[1].body).toContain('"status":"rejected"');
      expect(statusCall[1].body).not.toContain('"concept"');
    });
  });
});

describe("DebriefArtifact — progressive disclosure of 'The walk' (O2 #230 / S2 default flip)", () => {
  it("S2 — EXPANDS the walk by default (deep-by-default); the toggle offers to hide it", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // S2 (round-14) flips the DEFAULT to open — a reader understanding-to-learn
    // gets the deep walk above the fold without a click.
    const toggle = screen.getByTestId("debrief-walk-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The section content is on screen…
    expect(screen.getByText("Centralized the TTL refresh in middleware")).toBeInTheDocument();
    // …and the toggle now offers to HIDE it (the skimmer's escape hatch survives).
    expect(toggle).toHaveTextContent(/Hide the walk \(2 sections\)/i);
    // The story stays above the walk: summary present.
    expect(screen.getByText("What we built")).toBeInTheDocument();
  });

  it("S2 — the O2 toggle STILL fully collapses the walk (the skimmer is served)", async () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const toggle = screen.getByTestId("debrief-walk-toggle");
    // Starts expanded (S2 default)…
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // …one click collapses it — the O2 progressive-disclosure affordance is intact.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Centralized the TTL refresh in middleware")).not.toBeInTheDocument();
    // …and clicking again re-expands.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Centralized the TTL refresh in middleware")).toBeInTheDocument();
  });

  it("a section carrying a live comment thread starts EXPANDED (unresolved comment never hidden)", () => {
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(debriefArtifact);
    useArtifactStore.setState({
      comments: {
        [debriefArtifact.id]: [
          {
            id: "gc_walk",
            sessionId: "s",
            author: "human",
            content: "WALK-SECTION-THREAD",
            createdAt: "2026-01-01T00:00:00.000Z",
            parentCommentId: null,
            target: { artifactId: debriefArtifact.id, sectionId: "debrief:0" },
          } as any,
        ],
      },
    } as any);
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // Auto-expanded: the section (and its live thread) is on screen without a click.
    expect(screen.getByTestId("debrief-walk-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Centralized the TTL refresh in middleware")).toBeInTheDocument();
    expect(screen.getByText("WALK-SECTION-THREAD")).toBeInTheDocument();
  });
});

describe("DebriefArtifact — 'Walk me through this' on a needs-your-eyes item (O2 #230)", () => {
  it("emits a scoped explain request naming the flagged item", async () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const item = screen.getByTestId("debrief-needs-eyes");
    await userEvent.click(within(item).getByTestId("walk-me-through-needs-eyes"));
    await waitFor(() => {
      const calls = (globalThis.fetch as any).mock.calls.filter(([u]: any[]) =>
        String(u).includes("/api/requests"),
      );
      expect(calls.length).toBeGreaterThan(0);
      const body = JSON.parse(calls[calls.length - 1][1].body);
      expect(body.intent).toBe("explain");
      expect(body.text).toContain("The expiry check in the middleware diff");
      expect(body.text).toContain("present_explainer");
    });
  });

  /**
   * P2 fix 2 (round-11 MED) — the REF TRAVELS. O2 passed `hasArtifactRef:
   * !!item.artifactRef` — a BOOLEAN — so the emitted text promised "scoped to
   * the linked artifact" while the id itself never left the browser: the agent
   * was told a link existed without being told what it pointed at.
   */
  it("the item's artifactRef TRAVELS — in the prose and in the structured scope", async () => {
    useArtifactStore.getState().addArtifact(changesetArtifact);
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const item = screen.getByTestId("debrief-needs-eyes");
    await userEvent.click(within(item).getByTestId("walk-me-through-needs-eyes"));
    await waitFor(() => {
      const calls = (globalThis.fetch as any).mock.calls.filter(([u]: any[]) =>
        String(u).includes("/api/requests"),
      );
      expect(calls.length).toBeGreaterThan(0);
      const body = JSON.parse(calls[calls.length - 1][1].body);
      // The fixture needs-your-eyes item links artifact "art_changeset_001".
      expect(body.text).toContain("the linked artifact art_changeset_001");
      expect(body.source).toBe("walk_me_through");
      expect(body.scope).toEqual({
        artifactId: "art_changeset_001",
        // P2 review F6 — the DEBRIEF the item was flagged in, so itemRef no
        // longer anchors into an artifact the scope never names.
        sourceArtifactId: "art_debrief_001",
        itemRef: "debrief:needs-your-eyes:0",
      });
    });
  });
});

/**
 * P2 fix 5 (round-11 MED) — the disclosure toggle was styled BYTE-IDENTICALLY to
 * the static section headings (text-xs font-semibold text-text-muted uppercase
 * tracking-wide, cursor:default), so "FULL WALK-THROUGH (3 SECTIONS)" read as an
 * empty section rather than a control. It must not be class-identical to a
 * heading, and it must carry interactive affordances.
 */
describe("DebriefArtifact — the disclosure reads as a CONTROL, not a heading (P2)", () => {
  it("is not styled as a static section heading", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const toggle = screen.getByTestId("debrief-walk-toggle");
    const heading = screen.getByText("What we built"); // the h4 it used to mimic
    expect(toggle.className).not.toBe(heading.className);
    // The heading mimicry itself is gone.
    expect(toggle.className).not.toContain("uppercase");
    expect(heading.className).toContain("uppercase");
  });

  it("carries interactive affordances: pointer cursor, border, hover state, rotating chevron", () => {
    render(<DebriefArtifact artifact={debriefArtifact} />);
    const toggle = screen.getByTestId("debrief-walk-toggle");
    expect(toggle.className).toContain("cursor-pointer");
    expect(toggle.className).toMatch(/\bborder\b/);
    expect(toggle.className).toMatch(/hover:bg-/);
    // The chevron rotates with the expanded state. S2 — expanded by default, so
    // it starts rotated; collapsing removes the rotation.
    const chevron = toggle.querySelector("[aria-hidden='true']")!;
    expect(chevron.className).toContain("transition-transform");
    expect(chevron.className).toContain("rotate-90");
  });

  it("S2 — the default label reads as the deep-by-default HIDE action, sentence case", () => {
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(debriefArtifact);
    render(<DebriefArtifact artifact={debriefArtifact} />);
    // Expanded by default → the control offers to hide, in plain sentence case
    // (never the uppercase heading mimicry P2 killed).
    expect(screen.getByTestId("debrief-walk-toggle")).toHaveTextContent(/Hide the walk/i);
  });
});
