import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StanceAliases } from "../ledger/StanceAliases";

/** #866 slice 2 — a fake daemon: an in-memory stance list behind the two routes. */
function fakeDaemon() {
  const stance = { id: "st_abc", concept: "plaintext password storage", reason: "hash", scope: "project", aliases: [] as string[], suggestedAliases: ["store raw passwords"] };
  const posts: unknown[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/stances")) return { ok: true, json: async () => ({ stances: [stance] }) };
    if (init?.method === "POST" && url.includes("/api/stances/st_abc/aliases")) {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (body.add?.[0] === "ab") return { ok: false, status: 400, json: async () => ({ error: "too short for an alias" }) };
      for (const a of body.add ?? []) { stance.aliases.push(a); stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== a); }
      for (const r of body.remove ?? []) { stance.aliases = stance.aliases.filter((x) => x !== r); stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== r); }
      return { ok: true, json: async () => ({ status: "updated" }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  return { fetchFn, posts };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("StanceAliases (#866 slice 2)", () => {
  it("confirms an agent suggestion, adds one by hand, shows a refusal, and removes an alias", async () => {
    const { fetchFn, posts } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
    expect(screen.getByText(/Suggested by the agent/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeInTheDocument());
    expect(posts[0]).toEqual({ add: ["store raw passwords"] });

    await userEvent.click(screen.getByRole("button", { name: "Add an alias to 'plaintext password storage'…" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Add an alias to 'plaintext password storage'" }), "ab");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("too short"));

    await userEvent.click(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeNull());
  });

  it("renders nothing when the daemon has no stance list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    const { container } = render(<StanceAliases />);
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });
});
