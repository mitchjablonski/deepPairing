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
import { useArtifactStore } from "../../stores/artifact";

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
});
