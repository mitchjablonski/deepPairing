import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Artifact, Comment } from "@deeppairing/shared";
import { MessageInput } from "../MessageInput";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";

const sessions = [
  { sessionId: "sess-auth-0001", title: "Auth refactor", live: true },
  { sessionId: "sess-bill-0002", title: "Billing migration", live: true },
];

beforeEach(() => {
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ agentFilter: "all" } as any);
  useReplayStore.setState({ active: false } as any);
  useConnectionStore.setState({ sessionId: "sess-auth-0001", activeSessions: sessions, connected: true } as any);
});

describe("#656 item 1 — the message box names its recipient", () => {
  it("names the tab's agent when more than one agent is around", () => {
    render(<MessageInput />);
    expect(screen.getByRole("textbox", { name: "Message the agent in Auth refactor" })).toBeInTheDocument();
    expect(screen.queryByTestId("message-recipient-mismatch")).toBeNull();
  });

  it("keeps the generic wording with a single agent", () => {
    useConnectionStore.setState({ activeSessions: [sessions[0]] } as any);
    render(<MessageInput />);
    expect(screen.getByRole("textbox", { name: "Message the agent" })).toBeInTheDocument();
  });

  it("when the filter shows another agent, says where messages go and offers an explicit Switch", () => {
    const switchSession = vi.fn();
    useConnectionStore.setState({ switchSession } as any);
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" } as any);
    render(<MessageInput />);
    expect(screen.getByTestId("message-recipient-mismatch")).toHaveTextContent(
      "Viewing Billing migration · messages go to Auth refactor",
    );
    // Nothing switched on its own.
    expect(switchSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Billing migration" }));
    expect(switchSession).toHaveBeenCalledWith("sess-bill-0002");
  });

  it("focuses the new recipient only once an explicit Switch hydrates", () => {
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" });
    useConnectionStore.setState({
      hydrated: true, hydratedBinding: null,
      switchSession: (sessionId) => useConnectionStore.setState({ sessionId, hydrated: false }),
    });
    const previous = render(<MessageInput />);
    const button = screen.getByRole("button", { name: "Switch to Billing migration" });
    button.focus();
    fireEvent.click(button);
    previous.unmount();
    render(<MessageInput />);
    const input = screen.getByRole("textbox", { name: "Message the agent in Billing migration" });
    expect(input).not.toHaveFocus();
    act(() => useConnectionStore.setState({ hydrated: true }));
    expect(input).toHaveFocus();
  });

  it("does not take focus after a failed Switch or a background rebind", () => {
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" });
    useConnectionStore.setState({ hydrated: true, hydratedBinding: null, switchSession: vi.fn() });
    render(<MessageInput />);
    const button = screen.getByRole("button", { name: "Switch to Billing migration" });
    button.focus();
    fireEvent.click(button);
    act(() => useConnectionStore.setState({ sessionId: "sess-bill-0002" }));
    expect(screen.getByRole("textbox", { name: "Message the agent in Billing migration" })).not.toHaveFocus();
  });

  it.each(["unfocused trigger", "focus moved", "pointer used", "input edited", "page hidden"] as const)(
    "does not take focus on hydration after %s",
    (interaction) => {
      useArtifactStore.setState({ agentFilter: "sess-bill-0002" });
      useConnectionStore.setState({
        hydrated: true, hydratedBinding: null,
        switchSession: (sessionId) => useConnectionStore.setState({ sessionId, hydrated: false }),
      });
      render(<><button type="button">Other action</button><MessageInput /></>);
      const button = screen.getByRole("button", { name: "Switch to Billing migration" });
      if (interaction !== "unfocused trigger") button.focus();
      fireEvent.click(button);
      if (interaction === "focus moved") {
        const other = screen.getByRole("button", { name: "Other action" });
        other.focus();
        other.blur();
      }
      if (interaction === "pointer used") fireEvent.pointerDown(document.body);
      if (interaction === "input edited") fireEvent.input(document.body);
      if (interaction === "page hidden") fireEvent(window, new Event("pagehide"));
      act(() => useConnectionStore.setState({ hydrated: true }));
      expect(screen.getByRole("textbox", { name: "Message the agent in Billing migration" })).not.toHaveFocus();
    },
  );

  it("#837 names the recipient and offers a Switch when All shows another session's artifact", () => {
    const switchSession = vi.fn();
    useConnectionStore.setState({ switchSession });
    const billing: Artifact = {
      id: "billing-page", sessionId: "sess-bill-0002", type: "page", title: "Billing plan",
      status: "draft", version: 1, parentId: null, content: {}, agentReasoning: null,
      createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
    };
    useArtifactStore.setState({ artifacts: [billing] });
    render(<MessageInput />);
    expect(screen.queryByTestId("message-recipient-mismatch")).toBeNull();

    act(() => useArtifactStore.getState().openArtifact(billing.id));
    const mismatch = screen.getByTestId("message-recipient-mismatch");
    expect(mismatch).toHaveTextContent("Viewing Billing migration · messages go to Auth refactor");
    expect(screen.getByRole("textbox", { name: "Message the agent in Auth refactor" })).toBeInTheDocument();
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(switchSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Switch to Billing migration" }));
    expect(switchSession).toHaveBeenCalledWith("sess-bill-0002");
  });

  it("#837 selects recent message history for the bound recipient before taking the last three", () => {
    const message = (id: string, sessionId: string, hour: number): Comment => ({
      id, sessionId, target: { artifactId: "__session__" }, parentCommentId: null, author: "agent",
      content: id, acknowledged: true, createdAt: `2026-06-01T0${hour}:00:00.000Z`,
    });
    useArtifactStore.setState({ comments: { __session__: [
      message("Auth message", "sess-auth-0001", 1),
      message("Billing one", "sess-bill-0002", 2),
      message("Billing two", "sess-bill-0002", 3),
      message("Billing three", "sess-bill-0002", 4),
    ] } });
    render(<MessageInput />);

    expect(screen.getByText("Auth message")).toBeInTheDocument();
    expect(screen.queryAllByText(/^Billing (one|two|three)$/)).toHaveLength(0);
    act(() => useConnectionStore.setState({ sessionId: "sess-bill-0002" }));
    expect(screen.queryByText("Auth message")).toBeNull();
    expect(screen.getAllByText(/^Billing (one|two|three)$/)).toHaveLength(3);
  });

  it("no mismatch line when the filter is on the tab's own agent", () => {
    useArtifactStore.setState({ agentFilter: "sess-auth-0001" } as any);
    render(<MessageInput />);
    expect(screen.queryByTestId("message-recipient-mismatch")).toBeNull();
  });

  it("Sol P2: a retained filter on an agent missing from the catalog still shows the mismatch; Switch is disabled", () => {
    const switchSession = vi.fn();
    useConnectionStore.setState({ switchSession, activeSessions: [sessions[0]] } as any); // B not registered yet
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" } as any);
    render(<MessageInput />);
    expect(screen.getByTestId("message-recipient-mismatch")).toHaveTextContent(
      "Viewing session …ill-0002 · messages go to Auth refactor",
    );
    const sw = screen.getByRole("button", { name: /switch to session …ill-0002/i });
    expect(sw).toBeDisabled();
    fireEvent.click(sw);
    expect(switchSession).not.toHaveBeenCalled();
  });

  it("Sol P2: a partial catalog holding only the filtered agent still names the bound recipient (short id)", () => {
    useConnectionStore.setState({ activeSessions: [sessions[1]] } as any); // bound A missing
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" } as any);
    render(<MessageInput />);
    expect(screen.getByTestId("message-recipient-mismatch")).toHaveTextContent(
      "Viewing Billing migration · messages go to session …uth-0001",
    );
    expect(screen.getByRole("textbox", { name: "Message the agent in session …uth-0001" })).toBeInTheDocument();
  });

  it("Sol P2: duplicate titles are disambiguated by short id", () => {
    useConnectionStore.setState({ activeSessions: [
      { sessionId: "sess-pair-0001", title: "Pair", live: true },
      { sessionId: "sess-pair-0002", title: "Pair", live: true },
    ], sessionId: "sess-pair-0001" } as any);
    useArtifactStore.setState({ agentFilter: "sess-pair-0002" } as any);
    render(<MessageInput />);
    expect(screen.getByTestId("message-recipient-mismatch")).toHaveTextContent(
      "Viewing Pair (air-0002) · messages go to Pair (air-0001)",
    );
  });

  it("Sol P2: while viewing another agent, Send still posts to the BOUND session", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "c1" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      useArtifactStore.setState({ agentFilter: "sess-bill-0002" } as any);
      render(<MessageInput />);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "please check the 401 path" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Send/ })); });
      const post = fetchMock.mock.calls.find(([u, init]: any[]) => String(u).includes("/api/comments") && init?.method === "POST") as any;
      expect(post).toBeTruthy();
      expect(post[1].headers["X-Session-Id"]).toBe("sess-auth-0001");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("Sol P2: replay hides the composer, so no mismatch line or Switch renders", () => {
    useArtifactStore.setState({ agentFilter: "sess-bill-0002" } as any);
    useReplayStore.setState({ active: true } as any);
    render(<MessageInput />);
    expect(screen.queryByTestId("message-recipient-mismatch")).toBeNull();
    expect(screen.queryByRole("button", { name: /switch to/i })).toBeNull();
  });
});

