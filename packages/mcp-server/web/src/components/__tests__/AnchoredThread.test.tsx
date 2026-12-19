/**
 * Replies to a comment on PART of an artifact (finding, passage, code excerpt,
 * plan step, requirement) used to sit behind a small button that only showed a
 * count. They are open under that part now, also once the artifact is closed.
 */
import type { ReactElement } from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { Artifact, Comment } from "@deeppairing/shared";
import { ResearchArtifact } from "../artifacts/ResearchArtifact";
import { PlanArtifact } from "../artifacts/PlanArtifact";
import { SpecArtifact } from "../artifacts/SpecArtifact";
import { DebriefArtifact } from "../artifacts/DebriefArtifact";
import { ArtifactPanel } from "../ArtifactPanel";
import { useArtifactStore } from "../../stores/artifact";
import { useReplayStore } from "../../stores/replay";

const REPLY = "Sixty seconds, set in config.";
const art = (type: string, content: unknown, status = "draft") => ({
  id: "art", type, version: 1, parentId: null, status, sessionId: "s", title: "T",
  createdAt: "2026-12-19T00:00:00.000Z", content,
}) as unknown as Artifact;
const comment = (id: string, target: object, over: object = {}) => ({
  id, sessionId: "s", author: "human", content: `Comment ${id}`, acknowledged: true, parentCommentId: null,
  createdAt: "2026-12-19T00:01:00.000Z", target: { artifactId: "art", ...target }, ...over,
}) as unknown as Comment;
const thread = (target: object) => [
  comment("q", target),
  comment("r", target, { author: "agent", content: REPLY, parentCommentId: "q", createdAt: "2026-12-19T00:02:00.000Z" }),
];
const seed = (artifact: Artifact, comments: Comment[]) =>
  useArtifactStore.setState({ artifacts: [artifact], comments: { art: comments } });

const finding = (over: object = {}) => ({ category: "risk", detail: "The cap is undefined", significance: "high", ...over });
const findings = (over?: object) => ({ summary: "s", findings: [finding(over)] });
const plan = { steps: [{ description: "Save", reasoning: "Keep drafts" }], estimatedChanges: 1 };
const spec = {
  objective: "o", context: "c", constraints: [], tasks: [], nonGoals: [], openQuestions: [],
  requirements: [{ id: "REQ-1", statement: "Must save", rationale: "why", acceptanceCriteria: ["saved"] }],
};

beforeEach(() => {
  useArtifactStore.getState().reset();
  useReplayStore.setState({ active: false });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
});
afterEach(() => vi.unstubAllGlobals());

const cases: Array<[string, () => Artifact, object, (a: Artifact) => ReactElement]> = [
  ["a finding", () => art("research", findings()), { findingIndex: 0 }, (a) => <ResearchArtifact artifact={a} />],
  ["a quoted passage", () => art("research", findings({ evidence: [{ snippet: "burst cap", explanation: "e", locator: { kind: "heading", value: "§5" } }] })),
    { findingIndex: 0, evidenceIndex: 0 }, (a) => <ResearchArtifact artifact={a} />],
  ["a code excerpt", () => art("research", findings({ evidence: [{ filePath: "a.ts", lineStart: 3, lineEnd: 3, snippet: "x()", explanation: "e" }] })),
    { findingIndex: 0, evidenceIndex: 0 }, (a) => <ResearchArtifact artifact={a} />],
  ["a plan step", () => art("plan", plan), { stepIndex: 0 }, (a) => <PlanArtifact artifact={a} />],
  ["a requirement", () => art("spec", spec), { requirementId: "REQ-1", stepIndex: 0, sectionId: "requirement" }, (a) => <SpecArtifact artifact={a} />],
];

describe("AnchoredThread", () => {
  it.each(cases)("shows the agent's reply on %s without a click, and hides it on request", (_name, make, target, view) => {
    const artifact = make();
    seed(artifact, thread(target));
    render(view(artifact));
    const box = screen.getByTestId("anchored-thread");
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
    const toggle = within(box).getByRole("button", { name: /^Hide 2 comments on / });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(screen.queryByText(REPLY)).not.toBeInTheDocument();
    expect(within(box).getByRole("button", { name: /^Show 2 comments on / })).toHaveAttribute("aria-expanded", "false");
  });

  it.each([cases[0]!, cases[1]!, cases[2]!, cases[4]!])("keeps the thread on %s readable once the artifact is closed", (_name, make, target, view) => {
    const artifact = { ...make(), status: "superseded" } as Artifact;
    seed(artifact, thread(target));
    render(view(artifact));
    expect(screen.getByText(REPLY)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Add a comment$/ })).not.toBeInTheDocument();
  });

  it("the Comment and Ask popovers hold only the composer, so nothing is shown twice", () => {
    const artifact = art("research", findings());
    seed(artifact, thread({ findingIndex: 0 }).map((c) => ({ ...c, intent: c.id === "q" ? "question" : "comment" }) as Comment));
    render(<ResearchArtifact artifact={artifact} />);
    fireEvent.click(screen.getByRole("button", { name: "Add a comment" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask the agent about this" }));
    expect(screen.getByPlaceholderText("Ask the agent to explain...")).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });

  it("leaves out a bare verdict, which the verdict chip already shows, but keeps one with a reason", () => {
    const target = { findingIndex: 0, sectionId: "verdict" };
    const artifact = art("research", findings());
    seed(artifact, [comment("v", target, { content: "Approved — finding #1" })]);
    const { unmount } = render(<ResearchArtifact artifact={artifact} />);
    expect(screen.queryByTestId("anchored-thread")).not.toBeInTheDocument();
    unmount();
    seed(artifact, [comment("v", target, { content: "Rejected: the cap is documented" })]);
    render(<ResearchArtifact artifact={artifact} />);
    expect(screen.getByTestId("anchored-thread")).toHaveTextContent("the cap is documented");
  });

  it("says on screen which thread is which when a finding and its excerpt both have one", () => {
    const artifact = art("research", findings({ evidence: [{ filePath: "src/retry.ts", lineStart: 3, lineEnd: 3, snippet: "x()", explanation: "e" }] }));
    seed(artifact, [comment("f", { findingIndex: 0 }), comment("e", { findingIndex: 0, evidenceIndex: 0 })]);
    render(<ResearchArtifact artifact={artifact} />);
    expect(screen.getByText("Hide 1 comment on finding 1")).toBeVisible();
    expect(screen.getByText("Hide 1 comment on src/retry.ts line 3")).toBeVisible();
  });

  it("keeps the file name of a long path in the button", () => {
    const artifact = art("research", findings({ evidence: [{ filePath: "packages/server/src/net/retry.ts", lineStart: 3, lineEnd: 3, snippet: "x()", explanation: "e" }] }));
    seed(artifact, [comment("c1", { findingIndex: 0, evidenceIndex: 0 })]);
    render(<ResearchArtifact artifact={artifact} />);
    expect(screen.getByRole("button", { name: "Hide 1 comment on …/net/retry.ts line 3" })).toBeInTheDocument();
  });

  it("keeps a rejection reason that happens to end like a bare verdict", () => {
    const target = { findingIndex: 0, sectionId: "verdict" };
    const artifact = art("research", findings());
    seed(artifact, [comment("v", target, { content: "Rejected: Duplicates the regression — finding #2" })]);
    render(<ResearchArtifact artifact={artifact} />);
    expect(screen.getByTestId("anchored-thread")).toHaveTextContent("Duplicates the regression");
  });

  it.each([cases[0]!, cases[1]!, cases[2]!, cases[4]!])("offers Mark resolved on an open question on %s, except during replay", (_name, make, target, view) => {
    const artifact = make();
    seed(artifact, [comment("q", target, { intent: "question" })]);
    const { unmount } = render(view(artifact));
    expect(screen.getByRole("button", { name: /Mark resolved/ })).toBeInTheDocument();
    unmount();
    useReplayStore.setState({ active: true });
    render(view(artifact));
    expect(screen.getByText("Comment q")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mark resolved/ })).not.toBeInTheDocument();
  });
});

describe("AnchoredThread across versions", () => {
  const v2 = (artifact: Artifact, content: unknown) => ({ ...artifact, id: "art2", version: 2, parentId: "art", content }) as Artifact;
  const seedChain = (a: Artifact, b: Artifact, comments: Comment[]) =>
    useArtifactStore.setState({ artifacts: [{ ...a, status: "superseded" } as Artifact, b], comments: { art: comments } });
  const row = (text: string) => screen.getByText(text).closest("[data-comment-anchor]") as HTMLElement;
  const [A, B] = [finding({ title: "Alpha", detail: "first" }), finding({ title: "Beta", detail: "second" })];

  it("follows a finding that moved, with its count", () => {
    const a = art("research", { summary: "s", findings: [A, B] });
    const b = v2(a, { summary: "s", findings: [B, A] });
    seedChain(a, b, thread({ findingIndex: 0 }));
    render(<ResearchArtifact artifact={b} />);
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
    expect(within(row("Alpha")).getByText(REPLY)).toBeInTheDocument();
    expect(within(row("Beta")).queryByTestId("anchored-thread")).not.toBeInTheDocument();
    expect(screen.queryByTestId("earlier-threads")).not.toBeInTheDocument();
  });

  it("lists a thread apart when its finding is gone or can't be told apart", () => {
    const a = art("research", { summary: "s", findings: [A, B] });
    const b = v2(a, { summary: "s", findings: [finding({ title: "Gamma", detail: "new" }), B] });
    seedChain(a, b, [...thread({ findingIndex: 0 }), comment("v", { findingIndex: 0, sectionId: "verdict" }, { content: "Approved — finding #1" })]);
    const { unmount } = render(<ResearchArtifact artifact={b} />);
    expect(within(row("Gamma")).queryByText(REPLY)).not.toBeInTheDocument();
    const earlier = screen.getByTestId("earlier-threads");
    expect(earlier).toHaveTextContent("Alpha (v1)");
    expect(within(earlier).getByText(REPLY)).toBeInTheDocument();
    expect(earlier).toHaveTextContent("Approved — finding #1");
    unmount();
    const twin = v2(a, { summary: "s", findings: [A, A] });
    seedChain(a, twin, thread({ findingIndex: 0 }));
    render(<ResearchArtifact artifact={twin} />);
    expect(within(screen.getByTestId("earlier-threads")).getByText(REPLY)).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });

  const chip = (n: number) => screen.getByRole("button", { name: new RegExp(`^Finding ${n}\\b`) });
  const verdict = comment("v", { findingIndex: 0, sectionId: "verdict" }, { content: "Approved — finding #1" });
  const C = finding({ title: "Gamma", detail: "third" });

  it("follows the finding's text, not a reused title, for the reply, the verdict and the progress count", () => {
    const pool = "The worker pool runs out under load";
    const a = art("research", { summary: "s", findings: [finding({ title: "Risk", detail: pool }), B, C] });
    const b = v2(a, { summary: "s", findings: [finding({ title: "Risk", detail: "No region is set" }), finding({ title: "Worker pool risk", detail: pool }), B, C] });
    seedChain(a, b, [...thread({ findingIndex: 0 }), verdict]);
    render(<ResearchArtifact artifact={b} />);
    expect(within(row("Worker pool risk")).getByText(REPLY)).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
    expect(chip(2).getAttribute("aria-label")).toMatch(/approved/i);
    expect(chip(1).getAttribute("aria-label")).not.toMatch(/approved/i);
    expect(screen.getByText(/1\s*\/\s*4/)).toBeInTheDocument();
  });

  it("a reworded finding keeps its conversation but not its verdict; an entirely new text under the same title keeps neither", () => {
    const a = art("research", { summary: "s", findings: [finding({ title: "Alpha", detail: "The retry cap is not set for the upload queue" }), B, C] });
    const b = v2(a, { summary: "s", findings: [finding({ title: "Alpha", detail: "The retry cap is set to ten for the upload queue" }), B, C] });
    seedChain(a, b, [...thread({ findingIndex: 0 }), verdict]);
    const { unmount } = render(<ResearchArtifact artifact={b} />);
    const part = screen.getAllByText("Alpha").map((e) => e.closest<HTMLElement>("[data-comment-anchor]")).find(Boolean)!;
    expect(within(part).getByText(REPLY)).toBeInTheDocument();
    expect(chip(1).getAttribute("aria-label")).not.toMatch(/approved/i);
    expect(screen.getByTestId("earlier-threads")).toHaveTextContent("Approved — finding #1");
    unmount();
    const replaced = v2(a, { summary: "s", findings: [finding({ title: "Alpha", detail: "Backups have no owner" }), B, C] });
    seedChain(a, replaced, [...thread({ findingIndex: 0 }), verdict]);
    render(<ResearchArtifact artifact={replaced} />);
    expect(within(screen.getByTestId("earlier-threads")).getByText(REPLY)).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });

  const at = (filePath: string) => [{ filePath, lineStart: 3, lineEnd: 3, snippet: "x()", explanation: "e" }];

  it("keeps an approval in history when only the recommendation changed, and follows a plain rename", () => {
    const capped = finding({ title: "Retries", detail: "Retries have no cap", recommendation: "Cap retries at three", evidence: at("retry.ts") });
    const a = art("research", { summary: "s", findings: [capped, B, C] });
    const changed = v2(a, { summary: "s", findings: [{ ...capped, recommendation: "Retry indefinitely" }, B, C] });
    seedChain(a, changed, [...thread({ findingIndex: 0 }), verdict]);
    const { unmount } = render(<ResearchArtifact artifact={changed} />);
    expect(chip(1).getAttribute("aria-label")).not.toMatch(/approved/i);
    expect(screen.getByTestId("earlier-threads")).toHaveTextContent("Approved — finding #1");
    expect(within(screen.getByTestId("earlier-threads")).queryByText(REPLY)).not.toBeInTheDocument();
    unmount();
    const renamed = v2(a, { summary: "s", findings: [B, { ...capped, title: "Unbounded retries" }, C] });
    seedChain(a, renamed, [...thread({ findingIndex: 0 }), verdict]);
    render(<ResearchArtifact artifact={renamed} />);
    expect(chip(2).getAttribute("aria-label")).toMatch(/approved/i);
    expect(screen.queryByTestId("earlier-threads")).not.toBeInTheDocument();
  });

  it("keeps the thread and the approval in history when the same sentence now points at something else", () => {
    const generic = "No owner is registered";
    const a = art("research", { summary: "s", findings: [finding({ title: "Cache cleanup", detail: generic, evidence: at("cache.ts") }), B, C] });
    const b = v2(a, { summary: "s", findings: [
      finding({ title: "Cache cleanup", detail: "The cache sweeper has no registered owner", evidence: at("cache.ts") }),
      finding({ title: "Backup job", detail: generic, evidence: at("backup.ts") }), B, C,
    ] });
    seedChain(a, b, [...thread({ findingIndex: 0 }), verdict]);
    const { unmount } = render(<ResearchArtifact artifact={b} />);
    expect(within(screen.getByTestId("earlier-threads")).getByText(REPLY)).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
    for (const n of [1, 2]) expect(chip(n).getAttribute("aria-label")).not.toMatch(/approved/i);
    unmount();
    // Same title and text, different file: a different subject.
    const moved = v2(a, { summary: "s", findings: [finding({ title: "Cache cleanup", detail: generic, evidence: at("backup.ts") }), B, C] });
    seedChain(a, moved, [...thread({ findingIndex: 0 }), verdict]);
    render(<ResearchArtifact artifact={moved} />);
    expect(within(screen.getByTestId("earlier-threads")).getByText(REPLY)).toBeInTheDocument();
    expect(chip(1).getAttribute("aria-label")).not.toMatch(/approved/i);
  });

  it.each([
    ["a link to another address", { snippet: "Terms", explanation: "e", locator: { kind: "url", value: "Terms", href: "https://x.example/a" } }, { locator: { kind: "url", value: "Terms", href: "https://x.example/b" } }],
    ["a different line range", { filePath: "a.ts", lineStart: 3, lineEnd: 4, snippet: "x()", explanation: "e" }, { lineEnd: 9 }],
  ])("does not carry a comment onto %s", (_name, before, change) => {
    const a = art("research", findings({ title: "Alpha", evidence: [before] }));
    const b = v2(a, findings({ title: "Alpha", evidence: [{ ...before, ...change }] }));
    seedChain(a, b, thread({ findingIndex: 0, evidenceIndex: 0 }));
    render(<ResearchArtifact artifact={b} />);
    expect(within(screen.getByTestId("earlier-threads")).getByText(REPLY)).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });

  it.each([
    ["a finding", "research", (evidence: unknown[]) => ({ summary: "s", findings: [finding({ title: "Alpha", evidence })] }), (a: Artifact) => <ResearchArtifact artifact={a} />],
    ["a debrief section", "debrief", (evidence: unknown[]) => ({ overview: "o", sections: [{ title: "Alpha", body: "b", evidence }] }), (a: Artifact) => <DebriefArtifact artifact={a} />],
  ] as const)("does not show a passage's thread under its replacement in %s", (_name, type, content, view) => {
    const passage = (snippet: string) => ({ snippet, explanation: "e", locator: { kind: "heading", value: "§5" } });
    const a = art(type, content([passage("old text"), passage("kept text")]));
    const b = v2(a, content([passage("kept text"), passage("other text")]));
    seedChain(a, b, [
      comment("gone", { findingIndex: 0, evidenceIndex: 0 }),
      comment("kept", { findingIndex: 0, evidenceIndex: 1 }),
    ]);
    render(view(b));
    const earlier = screen.getByTestId("earlier-threads");
    expect(within(earlier).getByText("Comment gone")).toBeInTheDocument();
    expect(within(earlier).queryByText("Comment kept")).not.toBeInTheDocument();
    expect(screen.getAllByText("Comment gone")).toHaveLength(1);
    expect(screen.getAllByText("Comment kept")).toHaveLength(1);
  });

  const req = (id: string) => ({ id, statement: `Must ${id}`, rationale: "why", acceptanceCriteria: ["ok"] });
  const specOf = (...ids: string[]) => ({ ...spec, requirements: ids.map(req) });

  it("resolves an old position-only requirement comment through its own version", () => {
    const a = art("spec", specOf("R1", "R2"));
    const b = v2(a, specOf("R2", "R1"));
    seedChain(a, b, thread({ stepIndex: 0, sectionId: "requirement" }));
    render(<SpecArtifact artifact={b} />);
    expect(screen.getByRole("button", { name: "Hide 2 comments on requirement R1" })).toBeInTheDocument();
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });

  it.each([["still there", ["R1"]], ["gone", ["R9"]]])("the panel shows a requirement comment once when the requirement is %s", async (_name, ids) => {
    const a = art("spec", specOf("R1"));
    const b = v2(a, specOf(...ids));
    seedChain(a, b, thread({ requirementId: "R1" }));
    useArtifactStore.setState({ selectedArtifactId: b.id });
    render(<ArtifactPanel />);
    await screen.findByText(`Must ${ids[0]}`, {}, { timeout: 5000 }); // the renderer loads lazily
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
  });
});
