/**
 * #866 slice 2 — "Other names for this? (optional)" at the reject step.
 * A fake daemon (a plain fetch function recording the requests and answering
 * like the status route) — no mocks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Artifact } from "@deeppairing/shared";
import { ArtifactStatusActions, checkRejectAliases, splitRejectAliases } from "../ArtifactStatusActions";
import { useArtifactStore } from "../../../stores/artifact";
import { useConnectionStore } from "../../../stores/connection";
import { useToastStore } from "../../../stores/toast";

function artifact(): Artifact {
  return {
    id: "art_x", sessionId: "s1", type: "plan", version: 1, parentId: null,
    title: "Keep config in a global object", status: "draft", content: { steps: [] }, agentReasoning: null,
    createdAt: "2026-12-12T10:00:00.000Z", updatedAt: "2026-12-12T10:00:00.000Z",
  };
}

interface Sent { url: string; body: Record<string, unknown> | null }
let sent: Sent[] = [];
let statusReply: Record<string, unknown> = { status: "updated", artifactId: "art_x" };
let failNextStatus = false;
/** When set, the comment POST waits for it (the receipt is in flight). */
let holdComment: Promise<void> | null = null;
/** The daemon refuses names the companion can't check (recovery paths). */
const DAEMON_ONLY_BAD = "stance retire";

async function fakeDaemon(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  sent.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  if (url.includes("/status") && failNextStatus) {
    failNextStatus = false;
    return new Response(JSON.stringify({ error: "busy", code: "lock_busy" }), { status: 503, headers: { "Content-Type": "application/json" } });
  }
  if (url.includes("/status")) {
    const aliases = (sent[sent.length - 1]!.body?.aliases ?? []) as string[];
    if (aliases.includes(DAEMON_ONLY_BAD)) {
      return new Response(JSON.stringify({ error: `"${DAEMON_ONLY_BAD}" would also match deepPairing's own recovery path`, code: "validation_error" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(statusReply), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  const body = sent[sent.length - 1]!.body ?? {};
  if (holdComment) await holdComment;
  const comment = { id: "cmt_reason1", sessionId: "s1", target: body.target, parentCommentId: null, author: "human", content: body.content, acknowledged: false, createdAt: new Date().toISOString() };
  return new Response(JSON.stringify({ comment }), { status: 200, headers: { "Content-Type": "application/json" } });
}

const statusBodies = () => sent.filter((s) => s.url.includes("/status")).map((s) => s.body!);
const commentPosts = () => sent.filter((s) => s.url.includes("/api/comments"));

beforeEach(() => {
  sent = [];
  failNextStatus = false;
  holdComment = null;
  statusReply = { status: "updated", artifactId: "art_x" };
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ artifacts: [artifact()] });
  useConnectionStore.setState({ autonomyLevel: "supervised" });
  vi.stubGlobal("fetch", fakeDaemon);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openReject() {
  render(<ArtifactStatusActions artifact={artifact()} />);
  await userEvent.type(screen.getByRole("textbox"), "keep config explicit");
  await userEvent.click(screen.getByRole("button", { name: /^reject$/i }));
}

describe("#866 slice 2 — other names at the reject step", () => {
  it("splits on commas and new lines, dropping blanks", () => {
    expect(splitRejectAliases(" config singleton,\nshared settings object\n\n , ")).toEqual(["config singleton", "shared settings object"]);
    expect(splitRejectAliases("")).toEqual([]);
  });

  it("is collapsed by default; names typed there ride along on the reject as `aliases`", async () => {
    await openReject();
    const details = screen.getByTestId("reject-aliases") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    expect(details.open).toBe(true);
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "config singleton, shared settings object");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).toMatchObject({ status: "rejected", aliases: ["config singleton", "shared settings object"] });
  });

  it("an empty field sends no `aliases` at all", async () => {
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).not.toHaveProperty("aliases");
  });

  it("a reject that landed without its names says so", async () => {
    statusReply = { status: "updated", artifactId: "art_x", aliasesNotSaved: "The stance changed while the reject was saving." };
    await openReject();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "config singleton");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.title === "Other names not saved")).toBe(true),
    );
  });

  it("the label keeps the CLI's distinction: a proposal gets a note, an edit can prompt, settings still apply", async () => {
    await openReject();
    const label = screen.getByText(/other words you or the agent might use/i).textContent ?? "";
    expect(label).toContain("a matching proposal gets a note naming this stance");
    expect(label).toContain("a matching edit can prompt you in Claude Code");
    expect(label).toContain("auto-approval settings still apply");
    expect(label).not.toMatch(/asks you first/);
  });

  it("checks the names it can before anything posts: a bad name sends no comment and no reject", async () => {
    expect(checkRejectAliases(["config singleton"])).toBeNull();
    expect(checkRejectAliases(["ab"])).toMatch(/too short/);
    expect(checkRejectAliases(["x".repeat(61)])).toMatch(/at most 60/);
    expect(checkRejectAliases(["config\u200bsingleton"])).toMatch(/invisible/);
    expect(checkRejectAliases(Array.from({ length: 13 }, (_, i) => `config name ${i}`))).toMatch(/this would make 13/);
    expect(checkRejectAliases(["Config Singleton", "config singleton"])).toBeNull();
    await openReject();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "ab");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/too short/);
    expect(sent).toEqual([]);
  });

  it("a reject with names sends its reason on the status request only: refused, then retried, no separate comment", async () => {
    await openReject();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    const field = screen.getByLabelText(/other words you or the agent might use/i);
    await userEvent.type(field, DAEMON_ONLY_BAD);
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(commentPosts()).toHaveLength(0);
    expect(statusBodies()[0]).toMatchObject({ feedback: "keep config explicit", aliases: [DAEMON_ONLY_BAD] });
    // Fix the name and retry.
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.clear(field);
    await userEvent.type(field, "config singleton");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(2));
    expect(statusBodies()[1]).toMatchObject({ status: "rejected", feedback: "keep config explicit", aliases: ["config singleton"] });
    expect(commentPosts()).toHaveLength(0);
  });

  it("refused, then the last name removed: the no-name path posts the comment once, as before", async () => {
    await openReject();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    const field = screen.getByLabelText(/other words you or the agent might use/i);
    await userEvent.type(field, DAEMON_ONLY_BAD);
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.clear(field);
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(2));
    expect(statusBodies()[1]).not.toHaveProperty("aliases");
    expect(commentPosts()).toHaveLength(1);
  });

  it("each mounted footer gets its own field id (inert panes stay mounted)", async () => {
    render(<><ArtifactStatusActions artifact={artifact()} /><ArtifactStatusActions artifact={{ ...artifact(), id: "art_y" }} /></>);
    const boxes = screen.getAllByRole("textbox");
    await userEvent.type(boxes[0]!, "keep config explicit");
    await userEvent.type(boxes[1]!, "keep config explicit");
    for (const b of screen.getAllByRole("button", { name: /^reject$/i })) await userEvent.click(b);
    const fields = screen.getAllByLabelText(/other words you or the agent might use/i);
    expect(fields).toHaveLength(2);
    expect(fields[0]!.id).not.toBe(fields[1]!.id);
  });

  it("round 4: a failed status after the reason posted, then a retry with an alias added, names the posted comment and posts no second one", async () => {
    failNextStatus = true;
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(commentPosts()).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Reject & remember" })).toBeEnabled());
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "config singleton");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(2));
    expect(statusBodies()[1]).toMatchObject({ feedback: "keep config explicit", aliases: ["config singleton"], reasonCommentId: "cmt_reason1" });
    expect(commentPosts()).toHaveLength(1);
  });

  it("round 4: the same retry with nothing changed names the posted comment too", async () => {
    failNextStatus = true;
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).toMatchObject({ reasonCommentId: "cmt_reason1" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Reject & remember" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(2));
    expect(statusBodies()[1]).toMatchObject({ feedback: "keep config explicit", reasonCommentId: "cmt_reason1" });
    expect(statusBodies()[1]).not.toHaveProperty("aliases");
    expect(commentPosts()).toHaveLength(1);
  });

  function gate() {
    let open!: () => void;
    const p = new Promise<void>((r) => { open = r; });
    return { p, open };
  }

  it("keeps one rejection in flight while its reason is posting", async () => {
    const g = gate();
    holdComment = g.p;
    await openReject();
    const concept = screen.getByRole("textbox", { name: /what pattern are you rejecting/i });
    const reason = screen.getByPlaceholderText(/why are you rejecting this/i);
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    const aliases = screen.getByLabelText(/other words you or the agent might use/i);

    await userEvent.type(concept, "config singleton{Enter}");
    try {
      await waitFor(() => expect(commentPosts()).toHaveLength(1));
      expect(aliases).toBeDisabled();
      await userEvent.keyboard("{Enter}{Escape} changed");
      expect(concept).toHaveValue("config singleton");
      expect(screen.getByRole("button", { name: "Reject & remember" })).toBeDisabled();
      await userEvent.click(reason);
      await userEvent.keyboard(" changed{Control>}{Enter}{/Control}");
      expect(reason).toHaveValue("keep config explicit");
      expect(commentPosts()).toHaveLength(1);
      expect(statusBodies()).toHaveLength(0);
    } finally {
      g.open();
    }
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).toMatchObject({
      status: "rejected", concept: "config singleton", feedback: "keep config explicit", reasonCommentId: "cmt_reason1",
    });
    expect(commentPosts()).toHaveLength(1);
  });

  it("round 5: a same-session reset while the reason POST is in flight (echo withheld): both status attempts send the id from the receipt", async () => {
    useConnectionStore.setState({ sessionId: "s1" });
    failNextStatus = true;
    const g = gate();
    holdComment = g.p;
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(commentPosts()).toHaveLength(1));
    // A same-session snapshot replaces the store; the saved row isn't in it
    // and no comment_added echo arrives.
    useArtifactStore.getState().reset();
    g.open();
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(useArtifactStore.getState().comments["art_x"] ?? []).toEqual([]);
    expect(statusBodies()[0]).toMatchObject({ status: "rejected", reasonCommentId: "cmt_reason1" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Reject & remember" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(2));
    expect(statusBodies()[1]).toMatchObject({ status: "rejected", feedback: "keep config explicit", reasonCommentId: "cmt_reason1" });
    expect(commentPosts()).toHaveLength(1);
  });

  it("round 5: a different-session switch while the reason POST is in flight still stops the status", async () => {
    useConnectionStore.setState({ sessionId: "s1" });
    const g = gate();
    holdComment = g.p;
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(commentPosts()).toHaveLength(1));
    useConnectionStore.setState({ sessionId: "s2" });
    useArtifactStore.getState().reset();
    g.open();
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.title === "Rejection not applied")).toBe(true),
    );
    expect(statusBodies()).toHaveLength(0);
  });
});

describe("#866 (`sts-pwk4`) — agent-suggested aliases at artifact reject", () => {
  function artifactWithSuggestions(): Artifact {
    return {
      ...artifact(),
      type: "code_change",
      content: {
        filePath: "src/config.ts",
        changeType: "modify",
        before: "",
        after: "export const cfg = {};",
        reasoning: "Shared config",
        concept: {
          name: "global mutable state",
          suggestedAliases: ["config singleton", "shared settings object"],
        },
      },
    };
  }

  it("shows unchecked chips in the open reject panel; blind submit saves zero aliases", async () => {
    const art = artifactWithSuggestions();
    (art.content as { concept: { suggestedAliases: unknown[] } }).concept.suggestedAliases = [
      "x",
      "bad\u200Bname",
      123,
      "config singleton",
      "shared settings object",
    ];
    useArtifactStore.setState({ artifacts: [art] });
    render(<ArtifactStatusActions artifact={art} />);
    await userEvent.type(screen.getByRole("textbox"), "keep config explicit");
    await userEvent.click(screen.getByRole("button", { name: /^reject$/i }));

    expect(screen.getByTestId("reject-suggested-aliases")).toHaveTextContent(/global mutable state.*asks for review, never blocks/i);
    expect(screen.queryByRole("button", { name: /bad\u200Bname/i })).not.toBeInTheDocument();
    const chip1 = screen.getByRole("button", { name: /config singleton/i });
    const chip2 = screen.getByRole("button", { name: /shared settings object/i });
    expect(chip1).toHaveAttribute("aria-pressed", "false");
    expect(chip2).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).not.toHaveProperty("aliases");
  });

  it("merges picked chips with typed names (case-insensitive dedupe) and hides/clears chips when pattern is edited", async () => {
    const art = artifactWithSuggestions();
    useArtifactStore.setState({ artifacts: [art] });
    render(<ArtifactStatusActions artifact={art} />);
    await userEvent.type(screen.getByRole("textbox"), "keep config explicit");
    await userEvent.click(screen.getByRole("button", { name: /^reject$/i }));

    await userEvent.click(screen.getByRole("button", { name: /config singleton/i }));
    expect(screen.getByRole("button", { name: /config singleton/i })).toHaveAttribute("aria-pressed", "true");

    // Editing the pattern hides AND clears the picked chip.
    const patternInput = screen.getByRole("textbox", { name: /what pattern are you rejecting/i });
    await userEvent.type(patternInput, " v2");
    expect(screen.queryByTestId("reject-suggested-aliases")).not.toBeInTheDocument();

    // Restoring the exact agent concept shows the chips again, still unchecked.
    await userEvent.clear(patternInput);
    await userEvent.type(patternInput, "global mutable state");
    const chip = screen.getByRole("button", { name: /config singleton/i });
    expect(chip).toHaveAttribute("aria-pressed", "false");

    // Pick one chip and type the same + a new name; submit dedupes and merges.
    await userEvent.click(chip);
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "CONFIG SINGLETON, global bag");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).toMatchObject({
      status: "rejected",
      aliases: ["config singleton", "global bag"],
    });
  });
});
