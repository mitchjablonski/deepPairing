/**
 * #866 slice 2 — "Other names for this?" on the per-option "Never suggest
 * this". A fake daemon (a plain fetch function recording requests and
 * answering like the never-suggest route) — no mocks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NeverSuggestControl } from "../NeverSuggestControl";
import { useToastStore } from "../../../stores/toast";
import { useConnectionStore } from "../../../stores/connection";

interface Sent { url: string; body: Record<string, unknown> | null }
let sent: Sent[] = [];
let reply: Record<string, unknown> = { status: "recorded" };
/** When set, the never-suggest reply waits for it (the request is in flight). */
let hold: Promise<void> | null = null;

async function fakeDaemon(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  sent.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  if (hold) await hold;
  return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
}
const posts = () => sent.filter((s) => s.url.includes("/never-suggest")).map((s) => s.body!);

beforeEach(() => {
  sent = [];
  reply = { status: "recorded" };
  hold = null;
  useConnectionStore.setState({ sessionId: "s1", projectRoot: "/proj/a" } as never);
  useToastStore.getState().dismissAll();
  vi.stubGlobal("fetch", fakeDaemon);
});
afterEach(() => vi.unstubAllGlobals());

function mount(onRecorded = () => {}) {
  render(<NeverSuggestControl decisionId="dec_1" optionId="b" optionTitle="Fly.io" onRecorded={onRecorded} />);
}
async function openPanel() {
  mount();
  await userEvent.click(screen.getByRole("button", { name: "Never suggest Fly.io" }));
}

describe("#866 — other names on Never suggest this", () => {
  it("the field mounts only with the open panel, collapsed by default", async () => {
    mount();
    expect(screen.queryByText("Other names for this? (optional)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/other words you or the agent might use/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Never suggest Fly.io" }));
    expect((screen.getByTestId("never-suggest-aliases") as HTMLDetailsElement).open).toBe(false);
  });

  it("names typed there ride along as `aliases`", async () => {
    await openPanel();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "edge functions host, Fly machines");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ aliases: ["edge functions host", "Fly machines"] });
  });

  it("an empty field sends the body exactly as before", async () => {
    await openPanel();
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({});
  });

  it("a bad name is caught before anything is sent", async () => {
    await openPanel();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "ab");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/too short.*Nothing was saved/);
    expect(sent).toEqual([]);
  });

  it("remembered but its names not saved: says so", async () => {
    reply = { status: "recorded", aliasesNotSaved: "The rejected option was saved, but its other names couldn't be saved." };
    const onRecorded = vi.fn();
    render(<NeverSuggestControl decisionId="dec_1" optionId="b" optionTitle="Fly.io" onRecorded={onRecorded} />);
    await userEvent.click(screen.getByRole("button", { name: "Never suggest Fly.io" }));
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "edge functions host");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalled());
    expect(useToastStore.getState().toasts.some((t) => t.title === "Other names for “Fly.io” not saved")).toBe(true);
  });

  function gate() {
    let open!: () => void;
    const p = new Promise<void>((r) => { open = r; });
    return { p, open };
  }

  it("while saving, the reason and names are read-only and Escape/Cancel can't close the panel", async () => {
    const g = gate();
    hold = g.p;
    await openPanel();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    const reason = screen.getByPlaceholderText("Reason (remembered across sessions)…");
    await userEvent.type(reason, "Requires another account");
    const field = screen.getByLabelText(/other words you or the agent might use/i);
    await userEvent.type(field, "edge functions host");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(field).toBeDisabled());
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(reason).toHaveAttribute("readonly");
    await userEvent.type(reason, " edit{Escape}");
    expect(reason).toHaveValue("Requires another account");
    expect(posts()).toEqual([{ reason: "Requires another account", aliases: ["edge functions host"] }]);
    expect(screen.getByRole("group", { name: "Never suggest Fly.io" })).toBeInTheDocument();
    expect((field as HTMLTextAreaElement).value).toBe("edge functions host");
    g.open();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Never suggest Fly.io" })).not.toBeInTheDocument());
  });

  it("a late 'names not saved' after a project switch leaves the new project untouched (no toast)", async () => {
    const g = gate();
    hold = g.p;
    reply = { status: "recorded", aliasesNotSaved: "The rejected option was saved, but its other names couldn't be saved." };
    await openPanel();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "edge functions host");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    useConnectionStore.setState({ sessionId: "s9", projectRoot: "/proj/b" } as never);
    const before = useToastStore.getState().toasts.length;
    g.open();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Never suggest Fly.io" })).not.toBeInTheDocument());
    expect(useToastStore.getState().toasts).toHaveLength(before);
  });
});

describe("#866 (`sts-pwk4`) — agent-suggested aliases on Never suggest this", () => {
  it("chips default unchecked and blind confirm sends empty body; picked chips merge with typed names", async () => {
    render(
      <NeverSuggestControl
        decisionId="dec_1"
        optionId="b"
        optionTitle="Fly.io"
        suggestedConceptLabel="pay-per-request hosting"
        suggestedAliases={["edge functions host", "fly machines"]}
        onRecorded={() => {}}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Never suggest Fly.io" }));
    expect(screen.getByTestId("reject-suggested-aliases")).toHaveTextContent(/pay-per-request hosting/i);
    expect(screen.getByRole("button", { name: /edge functions host/i })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /fly machines/i })).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({});

    await userEvent.click(screen.getByRole("button", { name: "Never suggest Fly.io" }));
    await userEvent.click(screen.getByRole("button", { name: /edge functions host/i }));
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "EDGE FUNCTIONS HOST, usage-billed compute");
    await userEvent.click(screen.getByRole("button", { name: "Remember as rejected" }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]).toEqual({ aliases: ["edge functions host", "usage-billed compute"] });
  });
});
