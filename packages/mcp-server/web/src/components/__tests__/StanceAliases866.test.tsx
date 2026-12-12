import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "@testing-library/react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StanceAliases } from "../ledger/StanceAliases";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionGraceStore } from "../../lib/connectionGrace";

/** #866 slice 2 — a fake daemon: an in-memory stance list behind the two routes. */
function fakeDaemon() {
  const stance = { id: "st_abc", revision: "rv_1", concept: "plaintext password storage", reason: "hash", scope: "project", aliases: [] as string[], suggestedAliases: ["store raw passwords"] };
  const posts: unknown[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/stances")) return { ok: true, json: async () => ({ stances: [stance] }) };
    if (init?.method === "POST" && url.includes("/api/stances/st_abc/aliases")) {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (body.revision !== stance.revision) return { ok: false, status: 409, json: async () => ({ error: "This stance changed since you reviewed it" }) };
      if (body.add?.[0] === "ab") return { ok: false, status: 400, json: async () => ({ error: "too short for an alias" }) };
      for (const a of body.add ?? []) { stance.aliases.push(a); stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== a); }
      for (const r of body.remove ?? []) { stance.aliases = stance.aliases.filter((x) => x !== r); stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== r); }
      return { ok: true, json: async () => ({ status: "updated" }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  return { fetchFn, posts };
}

const goOffline = () => useConnectionStore.setState({ connected: false, disconnectedSince: Date.now() } as any);
const reconnect = () => useConnectionStore.setState({ connected: true, disconnectedSince: null } as any);

beforeEach(() => {
  useConnectionStore.setState({ connected: true, hydrated: true, disconnectedSince: null, staleDaemon: false } as any);
  useConnectionGraceStore.setState({ everConnected: true, graceOver: false, hydrationStalled: false } as any);
});
afterEach(() => { vi.unstubAllGlobals(); reconnect(); });

describe("StanceAliases (#866 slice 2)", () => {
  it("confirms an agent suggestion, adds one by hand, shows a refusal, and removes an alias", async () => {
    const { fetchFn, posts } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
    expect(screen.getByText(/Suggested by the agent/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeInTheDocument());
    expect(posts[0]).toEqual({ add: ["store raw passwords"], revision: "rv_1" });

    await userEvent.click(screen.getByRole("button", { name: "Add an alias to 'plaintext password storage'…" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Add an alias to 'plaintext password storage'" }), "ab");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("too short"));

    await userEvent.click(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeNull());
  });

  it("offline: every act control is disabled with the reason, Enter submits nothing, and the draft survives to reconnect", async () => {
    const { fetchFn, posts } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Add an alias to 'plaintext password storage'…" }));
    const input = screen.getByRole("textbox", { name: "Add an alias to 'plaintext password storage'" });
    await userEvent.type(input, "md5 password");
    act(() => goOffline());
    for (const name of ["Confirm alias 'store raw passwords'", "Dismiss suggestion 'store raw passwords'", "Add"]) {
      const b = screen.getByRole("button", { name });
      expect(b).toBeDisabled();
      expect(b.getAttribute("title")).toMatch(/disconnected/);
    }
    await userEvent.type(input, "{enter}");
    expect(posts).toEqual([]);
    expect(input).toHaveValue("md5 password");
    act(() => reconnect());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(posts).toEqual([{ add: ["md5 password"], revision: "rv_1" }]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove alias 'md5 password'" })).toBeInTheDocument());
    act(() => goOffline());
    expect(screen.getByRole("button", { name: "Remove alias 'md5 password'" })).toBeDisabled();
  });

  it("a stale review (409) shows the refusal and reloads the list", async () => {
    const { fetchFn } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
    const listCalls = () => fetchFn.mock.calls.filter(([u]) => String(u).endsWith("/api/stances")).length;
    const loadsBefore = listCalls();
    // The row is replaced under the reviewer (new revision on the daemon).
    const post = fetchFn.getMockImplementation()!;
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: false, status: 409, json: async () => ({ error: "This stance changed since you reviewed it" }) } as any;
      return post(url, init);
    });
    await userEvent.click(screen.getByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("changed since you reviewed it"));
    await waitFor(() => expect(listCalls()).toBeGreaterThan(loadsBefore));
  });

  it("renders nothing when the daemon has no stance list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    const { container } = render(<StanceAliases />);
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });
});
