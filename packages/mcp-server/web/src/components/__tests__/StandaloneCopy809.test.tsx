import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Comment } from "@deeppairing/shared";
import { RequestComposerBanner } from "../RequestComposerBanner";
import { PageRuleOutControl } from "../artifacts/PageRuleOutControl";
import { PageReviewQueue } from "../artifacts/PageReviewQueue";
import type { QueueEntry } from "../../lib/pageReviewQueue";
import { ineligibleText } from "../../lib/stanceException";
import { useConnectionStore } from "../../stores/connection";

const STANDALONE_SID = "review_12345678_00000000-0000-4000-8000-000000000000";
const CLAUDE_SID = "sess_claude_809";
const RULE_OUT_TEXT = "keep an in-memory LRU cache across workers";

let prevSessionId: string | null = null;
let prevConnected = false;

beforeEach(() => {
  const s = useConnectionStore.getState();
  prevSessionId = s.sessionId;
  prevConnected = s.connected;
});

afterEach(() => {
  useConnectionStore.setState({ sessionId: prevSessionId, connected: prevConnected });
});

function ruleOutQueueProps(): { entries: QueueEntry[]; liveStances: Set<string> } {
  const comment: Comment = {
    id: "cmt_1",
    sessionId: STANDALONE_SID,
    target: {
      artifactId: "art_1",
      htmlAnchor: { kind: "element", locator: "#opt-lru", quote: RULE_OUT_TEXT, version: 1 },
    },
    parentCommentId: null,
    author: "human",
    content: "Pods drift with per-process caches.",
    ruleOut: { description: RULE_OUT_TEXT },
    acknowledged: false,
    createdAt: "2026-12-05T00:00:00.000Z",
  };
  const entries: QueueEntry[] = [
    { comment, index: 0, replies: 0, missing: false, state: { kind: "open", seen: false } },
  ];
  return { entries, liveStances: new Set([RULE_OUT_TEXT]) };
}

describe("#809 — companion web UI copy in standalone vs Claude Code sessions", () => {
  it("uses agent-neutral copy for RequestComposerBanner when standalone", async () => {
    const user = userEvent.setup();
    useConnectionStore.setState({ sessionId: STANDALONE_SID, connected: true });

    render(<RequestComposerBanner />);
    const trigger = screen.getByTestId("request-composer-trigger");
    expect(trigger).toHaveTextContent("Ask the agent for something");
    expect(trigger).not.toHaveTextContent("Claude");

    await user.click(trigger);
    expect(screen.getByTestId("request-composer")).toHaveTextContent("Ask the agent for something");
    expect(screen.getByTestId("request-composer")).not.toHaveTextContent("Claude");
  });

  it("keeps 'Ask Claude for something' when in a Claude Code session", () => {
    useConnectionStore.setState({ sessionId: CLAUDE_SID, connected: true });
    render(<RequestComposerBanner />);
    expect(screen.getByTestId("request-composer-trigger")).toHaveTextContent("Ask Claude for something");
  });

  it("de-Claudes PageRuleOutControl and PageReviewQueue in standalone sessions", async () => {
    const user = userEvent.setup();
    useConnectionStore.setState({ sessionId: STANDALONE_SID, connected: true });

    render(
      <PageRuleOutControl
        artifactId="art_1"
        anchor={{ kind: "element", locator: "#opt-lru", quote: RULE_OUT_TEXT, version: 1 }}
      />,
    );
    const opener = screen.getByRole("button", { name: "Rule this out" });
    expect(opener.getAttribute("title")).toContain("the agent won't present a page");
    expect(opener.getAttribute("title")).not.toContain("Claude");

    await user.click(opener);
    const panel = screen.getByTestId("page-rule-out-panel");
    expect(panel).toHaveTextContent("The agent won't present a page that still contains this text");
    expect(panel).not.toHaveTextContent("Claude");
    expect(screen.getByPlaceholderText(/the agent sees it/)).toBeInTheDocument();

    const { entries, liveStances } = ruleOutQueueProps();
    render(
      <PageReviewQueue
        entries={entries}
        counts={{ open: 1, addressed: 0, orphaned: 0 }}
        filter="open"
        onFilter={() => {}}
        highlightId={null}
        revealNonce={0}
        focusRow={false}
        onSelect={() => {}}
        fromVersion={() => undefined}
        liveStances={liveStances}
        variant="below"
      />,
    );
    const row = screen.getByTestId("page-annotation-ruled-out");
    expect(row).toHaveTextContent("Ruled out: The agent won't present a page that still contains");
    expect(row).not.toHaveTextContent("Claude");
  });

  it("uses neutral ineligibleText in standalone sessions while preserving Claude wording by default", () => {
    const standaloneRuleOut = ineligibleText("page_rule_out", { standalone: true });
    expect(standaloneRuleOut).toContain("Ask the agent to take it out of the page");
    expect(standaloneRuleOut).not.toContain("Claude");

    const standaloneEnded = ineligibleText("session_ended", { standalone: true });
    expect(standaloneEnded).toContain("That review session has ended");
    expect(standaloneEnded).not.toContain("Claude");

    expect(ineligibleText("page_rule_out")).toContain("Ask Claude to take it out of the page");
    expect(ineligibleText("session_ended")).toContain("That Claude session has ended");
  });
});
