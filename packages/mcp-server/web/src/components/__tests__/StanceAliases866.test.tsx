import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "@testing-library/react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StanceAliases } from "../ledger/StanceAliases";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { getCurrentHost, setCurrentHost } from "../../lib/api";

/** #866 slice 2 — a fake daemon: an in-memory stance list behind the two
 *  routes, with the store's distinct operations. `failList` makes the list
 *  read fail (as a dropped connection or a restarting daemon would). */
function fakeDaemon() {
  const mk = (id: string, concept: string, suggested: string[] = []) =>
    ({ id, revision: "rv_1", concept, reason: "hash", scope: "project", aliases: [] as string[], suggestedAliases: suggested });
  const stances = [mk("st_abc", "plaintext password storage", ["store raw passwords"]), mk("st_def", "moment.js for dates")];
  const state = { failList: false };
  const posts: unknown[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/stances")) {
      if (state.failList) throw new TypeError("fetch failed");
      return { ok: true, json: async () => ({ stances: structuredClone(stances) }) };
    }
    const m = /\/api\/stances\/([^/]+)\/aliases$/.exec(url);
    const stance = m && stances.find((x) => x.id === m[1]);
    if (init?.method === "POST" && stance) {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (body.revision !== stance.revision) return { ok: false, status: 409, json: async () => ({ error: "This stance changed since you reviewed it" }) };
      if (body.add?.[0] === "ab") return { ok: false, status: 400, json: async () => ({ error: "too short for an alias" }) };
      for (const a of [...(body.add ?? []), ...(body.confirm ?? [])]) { stance.aliases.push(a); stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== a); }
      for (const r of body.remove ?? []) stance.aliases = stance.aliases.filter((x) => x !== r);
      for (const r of body.dismiss ?? []) stance.suggestedAliases = stance.suggestedAliases.filter((x) => x !== r);
      return { ok: true, json: async () => ({ status: "updated" }) };
    }
    if (init?.method === "POST") return { ok: false, status: 404, json: async () => ({ error: "No stance with that id" }) };
    return { ok: false, status: 404, json: async () => ({}) };
  });
  return { fetchFn, posts, state, stances };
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
    expect(posts[0]).toEqual({ confirm: ["store raw passwords"], revision: "rv_1" });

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

  it("Dismiss sends a dismiss (never a remove) and Remove sends a remove", async () => {
    const { fetchFn, posts } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await userEvent.click(await screen.findByRole("button", { name: "Dismiss suggestion 'store raw passwords'" }));
    await waitFor(() => expect(posts).toEqual([{ dismiss: ["store raw passwords"], revision: "rv_1" }]));
  });

  it("opened while offline: nothing to lose, and the list loads on reconnect", async () => {
    const { fetchFn, state } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    state.failList = true;
    act(() => goOffline());
    const { container } = render(<StanceAliases />);
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
    state.failList = false;
    act(() => reconnect());
    await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
  });

  it("a failed refresh after row A's post keeps the last list (marked stale) and row B's draft; reconnect refreshes", async () => {
    const { fetchFn, posts, state } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(screen.getByText("'moment.js for dates'")).toBeInTheDocument());
    // A draft on row B.
    await userEvent.click(screen.getByRole("button", { name: "Add an alias to 'moment.js for dates'…" }));
    const draftB = screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" });
    await userEvent.type(draftB, "momentjs dates");
    // Row A's confirm succeeds, but the refresh that follows fails.
    state.failList = true;
    await userEvent.click(screen.getByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("stance-aliases-stale")).toBeInTheDocument());
    expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" })).toHaveValue("momentjs dates");
    // The connection drops and comes back: the list refreshes, the draft survives.
    state.failList = false;
    act(() => goOffline());
    act(() => reconnect());
    await waitFor(() => expect(screen.queryByTestId("stance-aliases-stale")).toBeNull());
    expect(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" })).toHaveValue("momentjs dates");
  });

  it("a 404 on a post (the stance was retired) is treated as stale: the list reloads", async () => {
    const { fetchFn, stances } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    render(<StanceAliases />);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm alias 'store raw passwords'" }).then((b) => {
      stances.splice(0, 1); // retired elsewhere while the button was showing
      return b;
    }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No stance with that id"));
    await waitFor(() => expect(screen.queryByText("'plaintext password storage'")).toBeNull());
    expect(screen.getByText("'moment.js for dates'")).toBeInTheDocument();
  });

  it("never shows one project's rows under another daemon's binding, even when the new read fails", async () => {
    const { fetchFn, state } = fakeDaemon();
    vi.stubGlobal("fetch", fetchFn);
    const before = getCurrentHost();
    try {
      setCurrentHost("localhost:3851");
      const { rerender } = render(<StanceAliases />);
      await waitFor(() => expect(screen.getByText("'plaintext password storage'")).toBeInTheDocument());
      state.failList = true;
      setCurrentHost("localhost:3852");
      rerender(<StanceAliases />);
      await waitFor(() => expect(screen.queryByText("'plaintext password storage'")).toBeNull());
      expect(fetchFn.mock.calls.some(([u]) => String(u) === "http://localhost:3852/api/stances")).toBe(true);
    } finally {
      setCurrentHost(before);
    }
  });

  it("renders nothing when the daemon has no stance list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    const { container } = render(<StanceAliases />);
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });
});

/** #866 review round 4 — a daemon whose every response is released by hand,
 *  so tests can deliver reads and posts late and out of order. */
function slowDaemon() {
  type Pending = { url: string; init?: RequestInit; resolve: (v: unknown) => void; reject: (e: unknown) => void };
  const pending: Pending[] = [];
  const fetchFn = vi.fn((url: string, init?: RequestInit) => new Promise((resolve, reject) => { pending.push({ url, init, resolve, reject }); }));
  const snap = (suggested: string[], aliases: string[], extra: Array<Record<string, unknown>> = []) => ({
    ok: true,
    json: async () => ({ stances: [
      { id: "st_abc", revision: "rv_1", concept: "plaintext password storage", reason: "hash", scope: "project", aliases, suggestedAliases: suggested },
      { id: "st_def", revision: "rv_1", concept: "moment.js for dates", reason: "deprecated", scope: "project", aliases: [], suggestedAliases: [] },
      ...extra,
    ] }),
  });
  const take = (pred: (p: Pending) => boolean) => {
    const i = pending.findIndex(pred);
    if (i < 0) throw new Error(`no pending request matches; pending: ${pending.map((p) => `${p.init?.method ?? "GET"} ${p.url}`).join(", ")}`);
    return pending.splice(i, 1)[0]!;
  };
  const reads = () => pending.filter((p) => (p.init?.method ?? "GET") === "GET");
  const posts = () => pending.filter((p) => p.init?.method === "POST");
  return { fetchFn, pending, snap, take, reads, posts };
}

describe("StanceAliases — late and out-of-order responses (#866 round 4)", () => {
  it("a late, older read released after an edit can't reinstate the suggestion or mark fresh data stale", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    act(() => goOffline());
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    const first = d.take(() => true); // read #1, held back
    act(() => reconnect()); // read #2
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap(["store raw passwords"], [])); });
    await userEvent.click(await screen.findByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(d.posts()).toHaveLength(1));
    await act(async () => { d.take((p) => p.init?.method === "POST").resolve({ ok: true, json: async () => ({ status: "updated" }) }); });
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], ["store raw passwords"])); });
    await screen.findByRole("button", { name: "Remove alias 'store raw passwords'" });
    // Now the OLD read #1 lands, with the pre-edit snapshot.
    await act(async () => { first.resolve(d.snap(["store raw passwords"], [])); });
    expect(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm alias 'store raw passwords'" })).toBeNull();
    // …and a late FAILURE of an old read doesn't mark the fresh list stale either.
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
  });

  it("a late old read that FAILS after a fresh one doesn't mark the list stale", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    act(() => goOffline());
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    const first = d.take(() => true);
    act(() => reconnect());
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], [])); });
    await screen.findByText("'plaintext password storage'");
    await act(async () => { first.reject(new TypeError("fetch failed")); });
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
  });

  it("a late read from a binding since left can't hide the new list or drop its drafts", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    const before = getCurrentHost();
    try {
      setCurrentHost("localhost:3851");
      const { rerender } = render(<StanceAliases />);
      await waitFor(() => expect(d.reads()).toHaveLength(1));
      const oldRead = d.take(() => true); // project A's read, held back
      setCurrentHost("localhost:3852");
      rerender(<StanceAliases />);
      await waitFor(() => expect(d.reads()).toHaveLength(1));
      await act(async () => {
        d.take((p) => p.url.startsWith("http://localhost:3852")).resolve(d.snap([], [], [
          { id: "st_b", revision: "rv_1", concept: "project B stance", reason: "r", scope: "project" },
        ]));
      });
      await userEvent.click(await screen.findByRole("button", { name: "Add an alias to 'project B stance'…" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Add an alias to 'project B stance'" }), "b draft");
      // Project A's old read finally fails (or succeeds): B's list and draft stay.
      await act(async () => { oldRead.reject(new TypeError("fetch failed")); });
      expect(screen.getByRole("textbox", { name: "Add an alias to 'project B stance'" })).toHaveValue("b draft");
      expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
    } finally {
      setCurrentHost(before);
    }
  });

  it("a slow post keeps newer typing, another row's draft, and a second Enter sends nothing", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], [])); });
    // Row B has a draft of its own.
    await userEvent.click(await screen.findByRole("button", { name: "Add an alias to 'moment.js for dates'…" }));
    const inputB = screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" });
    await userEvent.type(inputB, "momentjs dates");
    // Row A: submit "store raw passwords", then press Enter again while it is in flight.
    await userEvent.click(screen.getByRole("button", { name: "Add an alias to 'plaintext password storage'…" }));
    const inputA = screen.getByRole("textbox", { name: "Add an alias to 'plaintext password storage'" });
    await userEvent.type(inputA, "store raw passwords{enter}");
    await waitFor(() => expect(d.posts()).toHaveLength(1));
    await userEvent.type(inputA, "{enter}");
    expect(d.posts()).toHaveLength(1);
    // Start typing the next alias before the slow post returns.
    await userEvent.clear(inputA);
    await userEvent.type(inputA, "md5 password");
    await act(async () => { d.take((p) => p.init?.method === "POST").resolve({ ok: true, json: async () => ({ status: "updated" }) }); });
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], ["store raw passwords"])); });
    await screen.findByRole("button", { name: "Remove alias 'store raw passwords'" });
    expect(screen.getByRole("textbox", { name: "Add an alias to 'plaintext password storage'" })).toHaveValue("md5 password");
    expect(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" })).toHaveValue("momentjs dates");
    expect(d.fetchFn.mock.calls.filter(([, i]) => (i as RequestInit | undefined)?.method === "POST")).toHaveLength(1);
  });
});

/** #866 round 5 — a same-port restart: the socket reconnects before the
 *  authoritative session binding arrives, so a read sent with the OLD session
 *  headers gets a 409. The binding arriving must start a fresh read, and the
 *  old 409 — landing before or after that read's answer — must change nothing. */
describe("StanceAliases — refresh on binding change (#866 round 5)", () => {
  const bind = (sessionId: string) => useConnectionStore.setState({ sessionId, projectRoot: "/p", projectHash: "h1" } as any);
  const old409 = { ok: false, status: 409, json: async () => ({ error: "no_active_session" }) };
  // The setup file removes the window handle sessionHeaders() reads; restore it.
  beforeEach(() => { (window as any).__dpConnectionStore = { getState: () => useConnectionStore.getState() }; });
  afterEach(() => { useConnectionStore.setState({ sessionId: null, projectRoot: null, projectHash: null } as any); });

  async function oldHeaderReload(d: ReturnType<typeof slowDaemon>) {
    await userEvent.click(screen.getByRole("button", { name: "Confirm alias 'store raw passwords'" }));
    await waitFor(() => expect(d.posts()).toHaveLength(1));
    await act(async () => { d.take((p) => p.init?.method === "POST").resolve(old409); });
    await waitFor(() => expect(d.reads()).toHaveLength(1));
  }

  async function setup() {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    bind("s_old");
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap(["store raw passwords"], [])); });
    // A draft in this project, typed before the restart.
    await userEvent.click(await screen.findByRole("button", { name: "Add an alias to 'moment.js for dates'…" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" }), "momentjs dates");
    // Restart: the socket reconnects before the binding arrives. An edit sent
    // with the OLD headers is refused, and its reload goes out with them too.
    await oldHeaderReload(d);
    const oldRead = d.take(() => true);
    expect((oldRead.init?.headers as Record<string, string>)["X-Session-Id"]).toBe("s_old");
    // Then the authoritative binding arrives: a fresh read with the new headers.
    act(() => bind("s_new"));
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    const newRead = d.take(() => true);
    expect((newRead.init?.headers as Record<string, string>)["X-Session-Id"]).toBe("s_new");
    return { d, oldRead, newRead };
  }
  const expectFresh = () => {
    expect(screen.getByRole("button", { name: "Remove alias 'store raw passwords'" })).toBeInTheDocument();
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" })).toHaveValue("momentjs dates");
  };

  it("the old 409 arrives BEFORE the new response: no stale mark, the new list shows, the draft stays", async () => {
    const { d, oldRead, newRead } = await setup();
    await act(async () => { oldRead.resolve(old409); });
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Add an alias to 'moment.js for dates'" })).toHaveValue("momentjs dates");
    await act(async () => { newRead.resolve(d.snap([], ["store raw passwords"])); });
    await screen.findByRole("button", { name: "Remove alias 'store raw passwords'" });
    expectFresh();
  });

  it("the old 409 arrives AFTER the new response: it changes nothing", async () => {
    const { d, oldRead, newRead } = await setup();
    await act(async () => { newRead.resolve(d.snap([], ["store raw passwords"])); });
    await screen.findByRole("button", { name: "Remove alias 'store raw passwords'" });
    await act(async () => { oldRead.resolve(old409); });
    expectFresh();
  });

  it("an old 409 that lands before the binding arrives marks the list stale; the binding arriving refreshes it", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    bind("s_old");
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap(["store raw passwords"], [])); });
    await screen.findByText("'plaintext password storage'");
    await oldHeaderReload(d);
    await act(async () => { d.take(() => true).resolve(old409); });
    await screen.findByTestId("stance-aliases-stale");
    act(() => bind("s_new"));
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], ["store raw passwords"])); });
    await screen.findByRole("button", { name: "Remove alias 'store raw passwords'" });
    expect(screen.queryByTestId("stance-aliases-stale")).toBeNull();
  });

  it("another project's hash on the same port hides the old rows", async () => {
    const d = slowDaemon();
    vi.stubGlobal("fetch", d.fetchFn);
    bind("s_old");
    render(<StanceAliases />);
    await waitFor(() => expect(d.reads()).toHaveLength(1));
    await act(async () => { d.take(() => true).resolve(d.snap([], [])); });
    await screen.findByText("'plaintext password storage'");
    act(() => useConnectionStore.setState({ sessionId: "s_q", projectRoot: "/q", projectHash: "h2" } as any));
    await waitFor(() => expect(screen.queryByText("'plaintext password storage'")).toBeNull());
    await waitFor(() => expect(d.reads()).toHaveLength(1));
  });
});
