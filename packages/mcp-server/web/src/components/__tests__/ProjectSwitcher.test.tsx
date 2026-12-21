import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, within, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectSwitcher } from "../ProjectSwitcher";
import { setCurrentHost } from "../../lib/api";
import { useInboxStore, acceptInboxSnapshot } from "../../stores/inbox";
import { normalizeInbox } from "../../lib/inbox";
import { useArtifactStore } from "../../stores/artifact";
import { useReplayStore } from "../../stores/replay";
import type { Artifact } from "@deeppairing/shared";

/**
 * #848 — the switcher is the cross-project inbox (variant A). A FAKE daemon
 * answers the two reads it makes (/api/projects, /api/inbox) from in-memory
 * state the test can change, the way a real daemon's answers change.
 */
interface FakeDaemon {
  projects: unknown[];
  projectResponse?: { body: unknown; status: number };
  heldProjects?: Array<{
    query: string;
    signal: AbortSignal | null | undefined;
    release: (projects: unknown[]) => void;
  }>;
  inbox: { totals: unknown } & Record<string, unknown>;
  calls: string[];
  /** What each peer port answers to the click-time probe right now. */
  peerHashByPort: Record<number, string>;
  /** Companion credential the fake daemon expects (as the real one does). */
  companionToken: string;
  /**
   * When set, verify answers are HELD until the test releases them (in any
   * order), the way a slow probe of a busy port answers late.
   */
  heldVerifies?: Array<{ port: number; release: (verified: boolean) => void }>;
}

function installFakeDaemon(state: FakeDaemon): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost:29001");
    state.calls.push(url.pathname + url.search);
    const headers = new Headers(init?.headers);
    const companion = headers.get("X-DeepPairing-Companion") === state.companionToken;
    let body: unknown = {};
    if (url.pathname === "/api/projects") {
      const held = state.heldProjects;
      if (held) {
        return new Promise<Response>((resolve) => {
          held.push({
            query: url.search,
            signal: init?.signal,
            release: (projects) => resolve(Response.json({ projects })),
          });
        });
      }
      if (state.projectResponse) {
        return Response.json(state.projectResponse.body, { status: state.projectResponse.status });
      }
      body = { projects: state.projects };
    } else if (url.pathname === "/api/inbox") {
      body = companion
        ? { scope: "full", ...state.inbox }
        : { scope: "counts", generatedAt: state.inbox.generatedAt, totals: state.inbox.totals };
    } else if (url.pathname === "/api/inbox/verify") {
      if (!companion) return new Response("{}", { status: 403 });
      const port = Number(url.searchParams.get("port"));
      if (state.heldVerifies) {
        const held = state.heldVerifies;
        const verified = await new Promise<boolean>((resolve) => held.push({ port, release: resolve }));
        return new Response(JSON.stringify({ verified }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      body = { verified: state.peerHashByPort[port] === url.searchParams.get("hash") };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}

/** A recording fake for window.open (the peer tab). */
let opened: Array<{ url: string; target?: string; features?: string }> = [];

const projects = [
  { projectRoot: "/src/auth", projectHash: "aaaa0001", port: 29001, label: "auth-service", isSelf: true },
  { projectRoot: "/src/billing", projectHash: "bbbb0002", port: 29002, label: "billing-api", isSelf: false },
];

const item = (over: Record<string, unknown>) => ({
  artifactId: "a",
  type: "plan",
  title: "A plan",
  tier: "blocking",
  projectRoot: "/src/billing",
  projectName: "billing-api",
  projectHash: "bbbb0002",
  sessionId: "s_bill",
  live: true,
  port: 29002,
  version: "0.1.84",
  isSelf: false,
  verified: true,
  createdAt: new Date(Date.now() - 42 * 60_000).toISOString(),
  ...over,
});

const inboxOf = (items: ReturnType<typeof item>[], extra: Record<string, unknown> = {}) => ({
  generatedAt: new Date().toISOString(),
  items,
  totals: {
    items: items.length,
    actionable: items.filter((i) => i.live && !(i as { demo?: boolean }).demo).length,
    waitingOnAgent: 0,
    projectsChecked: 3,
    sessionsChecked: 4,
    liveProjects: 2,
    offlineProjects: 1,
    ...extra,
  },
});

let daemon: FakeDaemon;

beforeEach(() => {
  setCurrentHost("localhost:29001");
  useInboxStore.getState().reset();
  useArtifactStore.setState({ artifacts: [] });
  daemon = { projects, inbox: inboxOf([]), calls: [], peerHashByPort: { 29002: "bbbb0002" }, companionToken: "comp-848" };
  installFakeDaemon(daemon);
  (window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken = "comp-848";
  opened = [];
  vi.stubGlobal("open", (url: string, target?: string, features?: string) => {
    opened.push({ url, target, features });
    return null;
  });
});
afterEach(() => {
  vi.useRealTimers();
  useReplayStore.setState({ active: false, cursor: "" });
  vi.unstubAllGlobals();
  delete (window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken;
  setCurrentHost("");
});

describe("ProjectSwitcher — the cross-project inbox", () => {
  it("shows ONE amber count of what needs you, everywhere, this project included", async () => {
    daemon.inbox = inboxOf([
      item({ artifactId: "dec_idem", type: "decision", stakes: "high", title: "Where should idempotency keys live?" }),
      item({ artifactId: "plan_ttl", projectRoot: "/src/auth", projectName: "auth-service", isSelf: true, port: 29001, sessionId: "s_auth" }),
      item({ artifactId: "demo_plan", demo: true }),
      item({ artifactId: "dec_docs", type: "decision", live: false, port: undefined, projectRoot: "/src/docs", projectName: "docs-site" }),
    ]);
    render(<ProjectSwitcher />);
    const badge = await screen.findByTestId("inbox-count");
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-label")).toBe("2 items need you across 2 projects");
  });

  it("opens the inbox: groups, verb labels, honest destinations", async () => {
    daemon.inbox = inboxOf(
      [
        item({ artifactId: "dec_idem", type: "decision", stakes: "high", title: "Where should idempotency keys live?", presentedBy: "api-agent" }),
        item({ artifactId: "plan_ttl", projectRoot: "/src/auth", projectName: "auth-service", isSelf: true, port: 29001, sessionId: "s_auth", createdAt: new Date(Date.now() - 18 * 60_000).toISOString() }),
        item({ artifactId: "spec_push", type: "spec", tier: "review", version: "0.1.80", verified: false, title: "Push permission" }),
        item({ artifactId: "dec_docs", type: "decision", live: false, port: undefined, projectRoot: "/src/docs", projectName: "docs-site" }),
      ],
      { waitingOnAgent: 2 },
    );
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    const panel = await screen.findByTestId("inbox-panel");

    const blocking = within(panel).getByRole("region", { name: "Decisions and approvals" });
    const rows = within(blocking).getAllByTestId("inbox-row");
    expect(rows.map((r) => r.getAttribute("data-artifact-id"))).toEqual(["dec_idem", "plan_ttl"]);
    expect(within(rows[0]!).getByText("Pick an option")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("high stakes")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("api-agent")).toBeInTheDocument();

    // Another project: a button (no link to bypass the check); this project: in place.
    expect(rows[0]!.tagName).toBe("BUTTON");
    expect(rows[0]!.getAttribute("data-dest")).toBe("peer");
    expect(rows[1]!.getAttribute("data-dest")).toBe("here");
    // The companion read carried the credential, and the page dropped it from window.
    expect((window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken).toBeUndefined();

    const review = within(panel).getByRole("region", { name: "Review when you can" });
    // A live peer whose daemon can't confirm the link: listed, not linked.
    const unverified = within(review).getByTestId("inbox-row");
    expect(unverified.tagName).toBe("DIV");
    expect(unverified.getAttribute("data-dest")).toBe("unverified");
    expect(within(unverified).getByText(/its daemon can't confirm a direct link/)).toBeInTheDocument();

    const offline = within(panel).getByRole("region", { name: "Unreachable projects" });
    const off = within(offline).getByTestId("inbox-row");
    expect(off.tagName).toBe("DIV");
    expect(off.getAttribute("aria-disabled")).toBe("true");
    expect(within(off).getByText(/Couldn't reach docs-site. Refresh to retry/)).toBeInTheDocument();

    expect(screen.getByTestId("inbox-waiting-on-agents").textContent).toMatch(/2 questions you asked are waiting on agents/);
    // The project list stays below.
    expect(screen.getByText(/Switch project/)).toBeInTheDocument();
  });

  it("renders file-controlled strings as text, never markup", async () => {
    daemon.inbox = inboxOf([item({ title: "<img src=x onerror=alert(1)>", projectName: "<b>evil</b>" })]);
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    const panel = await screen.findByTestId("inbox-panel");
    expect(within(panel).getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.querySelector("b")).toBeNull();
  });

  it("an item answered in this tab leaves the count at once", async () => {
    daemon.inbox = inboxOf([
      item({ artifactId: "plan_ttl", projectRoot: "/src/auth", projectName: "auth-service", isSelf: true, port: 29001, sessionId: "s_auth" }),
      item({ artifactId: "dec_idem", type: "decision" }),
    ]);
    const plan = { id: "plan_ttl", type: "plan", status: "draft", title: "A plan", content: {}, version: 1, sessionId: "s_auth", createdAt: new Date().toISOString() } as unknown as Artifact;
    useArtifactStore.setState({ artifacts: [plan] });
    render(<ProjectSwitcher />);
    expect((await screen.findByTestId("inbox-count")).textContent).toBe("2");
    act(() => useArtifactStore.setState({ artifacts: [{ ...plan, status: "approved" } as Artifact] }));
    expect(screen.getByTestId("inbox-count").textContent).toBe("1");
  });

  it("an item answered elsewhere leaves at the next read", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    render(<ProjectSwitcher />);
    expect((await screen.findByTestId("inbox-count")).textContent).toBe("1");
    daemon.inbox = inboxOf([]);
    await userEvent.click(screen.getByTestId("project-switcher"));
    await waitFor(() => expect(screen.queryByTestId("inbox-count")).not.toBeInTheDocument());
    expect(await screen.findByTestId("inbox-empty")).toHaveTextContent("Nothing needs you");
    expect(screen.getByTestId("inbox-empty")).toHaveTextContent("3 projects, 4 sessions checked · 1 unreachable");
    // The open read bypassed the caches.
    expect(daemon.calls).toContain("/api/inbox?fresh=1");
  });

  it("hidden with one project and nothing elsewhere; shown when another project has items", async () => {
    daemon.projects = [projects[0]];
    daemon.inbox = inboxOf([item({ artifactId: "here", isSelf: true, projectRoot: "/src/auth", port: 29001 })]);
    const { unmount } = render(<ProjectSwitcher />);
    await waitFor(() => expect(useInboxStore.getState().inbox).not.toBeNull());
    await act(async () => {});
    expect(screen.queryByTestId("project-switcher")).not.toBeInTheDocument();
    unmount();

    useInboxStore.getState().reset();
    // A fresh page load gets a fresh injection.
    (window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken = "comp-848";
    daemon.inbox = inboxOf([item({ artifactId: "off", live: false, port: undefined })]);
    render(<ProjectSwitcher />);
    expect(await screen.findByTestId("project-switcher")).toBeInTheDocument();
    // Offline work is listed, but not counted: nothing there can take an answer.
    expect(screen.queryByTestId("inbox-count")).not.toBeInTheDocument();
  });

  it("carries the chosen project's identity in case its port changes hands", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, search: "" });
    render(<ProjectSwitcher />);
    await userEvent.click(await screen.findByTestId("project-switcher"));
    const list = within(await screen.findByTestId("inbox-projects"));
    const peer = list.getByRole("button", { name: /billing-api/ });
    await waitFor(() => expect(peer).toBeEnabled());
    await userEvent.click(peer);
    expect(assign).toHaveBeenCalledExactlyOnceWith("http://localhost:29002/?project=bbbb0002");
  });

  it("keeps a manual project refresh ahead of a slow cached poll", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "remote" })]);
    const held: NonNullable<FakeDaemon["heldProjects"]> = [];
    daemon.heldProjects = held;
    const freshPeer = { ...projects[1], label: "New billing daemon", port: 29003 };
    render(<ProjectSwitcher />);
    await userEvent.click(await screen.findByTestId("project-switcher"));
    expect(held.map((request) => request.query)).toEqual(["", "?fresh=1"]);
    expect(held[0]!.signal?.aborted).toBe(true);

    // A catch-up poll must also leave the fresh response in charge.
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(held).toHaveLength(2);
    await act(async () => held[1]!.release([projects[0]!, freshPeer]));
    const list = within(screen.getByTestId("inbox-projects"));
    expect(list.getByRole("button", { name: /New billing daemon/ })).toBeInTheDocument();

    // The mock still responds to the aborted poll, as a response racing
    // cancellation could have already started arriving.
    await act(async () => held[0]!.release(projects));
    expect(list.getByRole("button", { name: /New billing daemon/ })).toBeInTheDocument();
    expect(list.queryByRole("button", { name: /billing-api/ })).not.toBeInTheDocument();
  });

  it.each([503, 200])("keeps refresh available after an unusable project response (%s)", async (status) => {
    render(<ProjectSwitcher />);
    await userEvent.click(await screen.findByTestId("project-switcher"));
    const list = within(await screen.findByTestId("inbox-projects"));
    expect(list.getByRole("button", { name: /billing-api/ })).toBeInTheDocument();

    const unexpected = { ...projects[1], label: "Unexpected project", port: 29003 };
    daemon.projectResponse = {
      status,
      body: { projects: status === 503 ? [unexpected] : [unexpected, { ...projects[0], port: "29001" }] },
    };
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    expect(await screen.findByText("Couldn’t refresh projects.")).toBeInTheDocument();
    expect(screen.getByTestId("inbox-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-projects")).not.toBeInTheDocument();

    daemon.projectResponse = undefined;
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    expect(within(await screen.findByTestId("inbox-projects")).getByRole("button", { name: /billing-api/ })).toBeInTheDocument();
    expect(screen.queryByText("Couldn’t refresh projects.")).not.toBeInTheDocument();
  });

  it("keeps an open panel through a healthy self-only retry and hides it after closing", async () => {
    daemon.projects = [projects[0]!];
    daemon.projectResponse = { status: 503, body: { error: "unavailable" } };
    render(<ProjectSwitcher />);
    await userEvent.click(await screen.findByTestId("project-switcher"));
    await screen.findByText("Couldn’t refresh projects.");

    daemon.projectResponse = undefined;
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    const list = within(await screen.findByTestId("inbox-projects"));
    expect(list.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByTestId("inbox-dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("project-switcher"));
    expect(screen.queryByTestId("project-switcher")).not.toBeInTheDocument();
  });

  it("disables stale targets during a fresh read and allows retry after a stalled request", async () => {
    vi.useFakeTimers();
    render(<ProjectSwitcher />);
    await act(async () => {});
    const held: NonNullable<FakeDaemon["heldProjects"]> = [];
    daemon.heldProjects = held;
    fireEvent.click(screen.getByTestId("project-switcher"));
    const stale = within(screen.getByTestId("inbox-projects")).getByRole("button", { name: /billing-api/ });
    expect(stale).toBeDisabled();

    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(held[0]!.signal?.aborted).toBe(true);
    expect(screen.queryByTestId("inbox-projects")).not.toBeInTheDocument();
    expect(screen.getByText("Couldn’t refresh projects.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry projects" }));
    expect(held).toHaveLength(2);
    await act(async () => held[1]!.release(projects));
    expect(within(screen.getByTestId("inbox-projects")).getByRole("button", { name: /billing-api/ })).toBeEnabled();
  });

  it("drops the prior project response and cancels discovery on unmount", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "remote" })]);
    const held: NonNullable<FakeDaemon["heldProjects"]> = [];
    daemon.heldProjects = held;
    const { rerender, unmount } = render(<ProjectSwitcher />);
    expect(held).toHaveLength(1);
    setCurrentHost("localhost:29003");
    rerender(<ProjectSwitcher />);
    expect(held).toHaveLength(2);
    expect(held[0]!.signal?.aborted).toBe(true);
    await act(async () => held[0]!.release(projects));
    await userEvent.click(await screen.findByTestId("project-switcher"));
    expect(screen.queryByTestId("inbox-projects")).not.toBeInTheDocument();
    expect(held).toHaveLength(3);
    unmount();
    expect(held[2]!.signal?.aborted).toBe(true);
  });

  it("a peer row checks first, then offers a real link the human opens (panel stays open)", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await userEvent.click(await screen.findByTestId("inbox-row"));
    const link = await screen.findByTestId("inbox-open-peer");
    expect(daemon.calls).toContain("/api/inbox/verify?port=29002&hash=bbbb0002");
    // Nothing was script-opened: the tab opens from the human's own click.
    expect(opened).toHaveLength(0);
    expect(screen.getByTestId("inbox-panel")).toBeInTheDocument();
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("http://localhost:29002/?session=s_bill&artifact=dec_idem&view=focus&project=bbbb0002");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link).toHaveTextContent("Open in billing-api ↗");
  });

  it("a late refusal cannot disable the same peer after a completed refresh", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    daemon.heldVerifies = [];
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await userEvent.click(await screen.findByTestId("inbox-row"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(1));

    const before = useInboxStore.getState().generation;
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    await waitFor(() => expect(useInboxStore.getState().generation).toBeGreaterThan(before));
    await act(async () => daemon.heldVerifies![0]!.release(false));
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    const row = screen.getByTestId("inbox-row");
    expect(row.getAttribute("data-dest")).toBe("peer");
    await userEvent.click(row);
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(2));
    await act(async () => daemon.heldVerifies![1]!.release(true));
    expect(await screen.findByTestId("inbox-open-peer")).toBeInTheDocument();
  });

  it("a refused peer row is disabled, then recovers on refresh", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    daemon.peerHashByPort = { 29002: "cccc0003" };
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await userEvent.click(await screen.findByTestId("inbox-row"));
    const hint = await screen.findByText(/Couldn't confirm billing-api still runs there/);
    expect(hint.closest("[data-testid=inbox-row]")!.getAttribute("data-dest")).toBe("unverified");
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(opened).toHaveLength(0);

    daemon.peerHashByPort = { 29002: "bbbb0002" };
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    await waitFor(() => expect(screen.getByTestId("inbox-row").getAttribute("data-dest")).toBe("peer"));
    await userEvent.click(screen.getByTestId("inbox-row"));
    expect(await screen.findByTestId("inbox-open-peer")).toBeInTheDocument();
  });

  it("a check that completes after the row moved to another port is discarded (success or failure)", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", port: 29002 })]);
    daemon.heldVerifies = [];
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await userEvent.click(await screen.findByTestId("inbox-row"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(1));
    expect(daemon.calls).toContain("/api/inbox/verify?port=29002&hash=bbbb0002");

    // The same project/session/artifact now answers on another port.
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", port: 29007 })]);
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    await waitFor(() => expect(daemon.calls.filter((c) => c.startsWith("/api/inbox?")).length).toBeGreaterThan(0));
    // Check on the NEW port, then let the OLD probe (port A) succeed last.
    await waitFor(() => expect(screen.getByTestId("inbox-row")).not.toBeDisabled());
    await userEvent.click(screen.getByTestId("inbox-row"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(2));
    expect(daemon.heldVerifies![1]!.port).toBe(29007);
    await act(async () => daemon.heldVerifies![0]!.release(true));
    // Port A's success does not verify the row that now points at B.
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-row").getAttribute("data-dest")).toBe("peer");
    await act(async () => daemon.heldVerifies![1]!.release(true));
    const link = await screen.findByTestId("inbox-open-peer");
    expect(link.getAttribute("href")).toBe("http://localhost:29007/?session=s_bill&artifact=dec_idem&view=focus&project=bbbb0002");

    // And the reverse: a LATE FAILURE from an old destination never disables
    // the current one.
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", port: 29008 })]);
    daemon.heldVerifies = [];
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    await waitFor(() => expect(screen.getByTestId("inbox-row").getAttribute("data-dest")).toBe("peer"));
    await userEvent.click(screen.getByTestId("inbox-row"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(1));
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", port: 29009 })]);
    await userEvent.click(screen.getByTestId("inbox-refresh"));
    await waitFor(() => expect(screen.getByTestId("inbox-row")).not.toBeDisabled());
    await act(async () => daemon.heldVerifies![0]!.release(false));
    const row = screen.getByTestId("inbox-row");
    expect(row.getAttribute("data-dest")).toBe("peer");
    expect(row).not.toBeDisabled();
  });

  it("a verified link survives a poll that keeps the same destination", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await userEvent.click(await screen.findByTestId("inbox-row"));
    await screen.findByTestId("inbox-open-peer");
    const generation = useInboxStore.getState().generation;
    // A new read lands with the same item at the same href.
    await act(async () => {
      await useInboxStore.getState().load({ fresh: true });
    });
    expect(useInboxStore.getState().generation).toBe(generation + 1);
    const link = screen.getByTestId("inbox-open-peer");
    expect(link.getAttribute("href")).toBe("http://localhost:29002/?session=s_bill&artifact=dec_idem&view=focus&project=bbbb0002");
    // A read that MOVES it retires the link.
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", port: 29007 })]);
    await act(async () => {
      await useInboxStore.getState().load({ fresh: true });
    });
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-row").getAttribute("data-dest")).toBe("peer");
  });

  it("keyboard activation moves focus from the removed button to the verified link", async () => {
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision" })]);
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    const row = await screen.findByTestId("inbox-row");
    row.focus();
    await userEvent.keyboard("{Enter}");
    const link = await screen.findByTestId("inbox-open-peer");
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  /** Open the panel on these items; returns the rows. */
  async function openWith(items: ReturnType<typeof item>[]) {
    daemon.inbox = inboxOf(items);
    render(<ProjectSwitcher />);
    await screen.findByTestId("inbox-count");
    await userEvent.click(screen.getByTestId("project-switcher"));
    await screen.findAllByTestId("inbox-row");
  }
  const rowOf = (id: string) => screen.getAllByTestId("inbox-row").find((r) => r.getAttribute("data-artifact-id") === id)!;
  const reread = async (items: ReturnType<typeof item>[]) => {
    daemon.inbox = inboxOf(items);
    await act(async () => {
      await useInboxStore.getState().load({ fresh: true });
    });
  };

  it("a busy check stays focusable, ignores a second activation, and Tab-away keeps focus where the person put it", async () => {
    daemon.heldVerifies = [];
    await openWith([item({ artifactId: "dec_a", type: "decision" }), item({ artifactId: "dec_b", type: "decision", sessionId: "s_b" })]);
    const a = rowOf("dec_a");
    a.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(1));
    // Busy: aria-disabled, NOT disabled — still focusable, and inert.
    expect(a).toHaveAttribute("aria-disabled", "true");
    expect(a).not.toBeDisabled();
    expect(document.activeElement).toBe(a);
    await userEvent.keyboard("{Enter}");
    expect(daemon.heldVerifies).toHaveLength(1);
    // Tab to B while A's probe is pending, then A succeeds.
    await userEvent.tab();
    const b = rowOf("dec_b");
    expect(document.activeElement).toBe(b);
    await act(async () => daemon.heldVerifies![0]!.release(true));
    expect(await screen.findByTestId("inbox-open-peer")).toHaveAttribute("href", expect.stringContaining("artifact=dec_a"));
    // A did not steal focus back: the next Enter acts on B, which was chosen.
    expect(document.activeElement).toBe(b);
  });

  it("a focused link retired by a refresh hands focus back to its row", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" })]);
    rowOf("dec_idem").focus();
    await userEvent.keyboard("{Enter}");
    const link = await screen.findByTestId("inbox-open-peer");
    await waitFor(() => expect(document.activeElement).toBe(link));
    // The destination changes: the link retires; focus lands on the row.
    await reread([item({ artifactId: "dec_idem", type: "decision", port: 29007 })]);
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(rowOf("dec_idem"));
  });

  it("a focused link retired by its TTL hands focus back to its row", async () => {
    // Fake timers that still advance with real time, so userEvent works.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    await openWith([item({ artifactId: "dec_idem", type: "decision" })]);
    rowOf("dec_idem").focus();
    await userEvent.keyboard("{Enter}");
    const link = await screen.findByTestId("inbox-open-peer");
    await waitFor(() => expect(document.activeElement).toBe(link));
    act(() => {
      vi.advanceTimersByTime(20_001);
    });
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(rowOf("dec_idem"));
  });

  it("a changed destination retires the verification for good: A → B → A does not revive it", async () => {
    const atA = [item({ artifactId: "dec_idem", type: "decision", port: 29002 })];
    const atB = [item({ artifactId: "dec_idem", type: "decision", port: 29007 })];
    await openWith(atA);
    await userEvent.click(rowOf("dec_idem"));
    await screen.findByTestId("inbox-open-peer");
    await reread(atB);
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    await reread(atA);
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(rowOf("dec_idem").getAttribute("data-dest")).toBe("peer");

    // And a probe of A still in flight across A → B → A is dead on arrival.
    daemon.heldVerifies = [];
    await userEvent.click(rowOf("dec_idem"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(1));
    await reread(atB);
    await reread(atA);
    await act(async () => daemon.heldVerifies![0]!.release(true));
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    // A late FAILURE from that dead probe doesn't disable the row either.
    await userEvent.click(rowOf("dec_idem"));
    await waitFor(() => expect(daemon.heldVerifies).toHaveLength(2));
    await reread(atB);
    await reread(atA);
    await act(async () => daemon.heldVerifies![1]!.release(false));
    expect(rowOf("dec_idem").getAttribute("data-dest")).toBe("peer");
  });

  it("during Replay before the artifact existed, the row uses its exact deep link instead of a no-op focus", async () => {
    const created = new Date().toISOString();
    const plan = { id: "plan_1", type: "plan", status: "draft", title: "A plan", content: {}, version: 1, sessionId: "s_auth", createdAt: created } as unknown as Artifact;
    useArtifactStore.setState({ artifacts: [plan] });
    useReplayStore.setState({ active: true, cursor: new Date(Date.parse(created) - 60_000).toISOString() });
    const focused: unknown[] = [];
    const onFocus = (e: Event) => focused.push((e as CustomEvent).detail);
    window.addEventListener("dp:focus-artifact", onFocus);
    try {
      await openWith([item({ artifactId: "plan_1", projectRoot: "/src/auth", projectName: "auth-service", projectHash: "aaaa0001", isSelf: true, port: 29001, sessionId: "s_auth" })]);
      const row = rowOf("plan_1");
      expect(row.getAttribute("href")).toContain("session=s_auth");
      let defaultPrevented: boolean | null = null;
      row.addEventListener("click", (e) => {
        defaultPrevented = e.defaultPrevented;
        e.preventDefault(); // jsdom: no real navigation
      });
      await userEvent.click(row);
      expect(focused).toEqual([]);
      // The component let the link navigate (it did not swallow the click).
      expect(defaultPrevented).toBe(false);

      // Outside Replay the same row focuses in place.
      useReplayStore.setState({ active: false, cursor: "" });
      await userEvent.click(screen.getByTestId("project-switcher"));
      await userEvent.click(await screen.findByTestId("inbox-row"));
      expect(focused).toEqual([{ artifactId: "plan_1" }]);
    } finally {
      window.removeEventListener("dp:focus-artifact", onFocus);
    }
  });

  it("a capped list never claims a project count it can't see", async () => {
    const rows = Array.from({ length: 60 }, (_, n) => item({ artifactId: `a_${n}`, sessionId: `s_${n}` }));
    daemon.inbox = { ...inboxOf(rows), truncated: 1, totals: { ...inboxOf(rows).totals, items: 61, actionable: 61 } };
    render(<ProjectSwitcher />);
    const badge = await screen.findByTestId("inbox-count");
    expect(badge.textContent).toBe("61");
    expect(screen.getByLabelText("61 items need you across your projects")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("project-switcher"));
    const panel = await screen.findByTestId("inbox-panel");
    expect(panel.textContent).toContain("61 across your projects");
    expect(panel.textContent).not.toMatch(/61 across 1 project/);
  });

  /** Focus the verified link for `id` (keyboard path). */
  async function focusVerifiedLink(id: string): Promise<HTMLElement> {
    rowOf(id).focus();
    await userEvent.keyboard("{Enter}");
    const link = await screen.findByTestId("inbox-open-peer");
    await waitFor(() => expect(document.activeElement).toBe(link));
    return link;
  }

  it("focus survives its row unmounting: a peer that goes offline keeps focus on its (moved) row", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" }), item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    await focusVerifiedLink("dec_idem");
    // The poll takes that peer offline: the row moves group (unmount + mount).
    await reread([
      item({ artifactId: "dec_idem", type: "decision", live: false, port: undefined }),
      item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" }),
    ]);
    const moved = rowOf("dec_idem");
    expect(moved.getAttribute("data-dest")).toBe("offline");
    expect(document.activeElement).toBe(moved);
  });

  it("focus whose row is gone lands on Refresh", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" }), item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    await focusVerifiedLink("dec_idem");
    await reread([item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    expect(document.activeElement).toBe(screen.getByTestId("inbox-refresh"));
  });

  it("focus the person moved to another control is never taken back", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" }), item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    await focusVerifiedLink("dec_idem");
    const elsewhere = within(screen.getByTestId("inbox-projects")).getAllByRole("button")[0]!;
    act(() => elsewhere.focus());
    await act(async () => {}); // let the blur bookkeeping settle
    await reread([item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a failed check that replaces its button keeps focus on the row", async () => {
    daemon.peerHashByPort = { 29002: "cccc0003" };
    await openWith([item({ artifactId: "dec_idem", type: "decision" })]);
    rowOf("dec_idem").focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(rowOf("dec_idem").getAttribute("data-dest")).toBe("unverified"));
    expect(document.activeElement).toBe(rowOf("dec_idem"));
  });

  it("an expired link is refused at activation even if its timer never ran (clock jump)", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" })]);
    await userEvent.click(rowOf("dec_idem"));
    const link = await screen.findByTestId("inbox-open-peer");
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 20_001);
    try {
      // A document listener runs after React's root handler has decided.
      let prevented: boolean | null = null;
      const seen = (e: Event) => {
        if (e.target === link) { prevented = e.defaultPrevented; e.preventDefault(); }
      };
      document.addEventListener("click", seen);
      try {
        await userEvent.click(link);
      } finally {
        document.removeEventListener("click", seen);
      }
      expect(prevented).toBe(true);
      expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
      // The panel stayed open; the row is back to its check button.
      expect(rowOf("dec_idem").getAttribute("data-dest")).toBe("peer");
    } finally {
      clock.mockRestore();
    }
  });

  it("a middle-click (auxclick) on an expired link is refused too", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" })]);
    await userEvent.click(rowOf("dec_idem"));
    const link = await screen.findByTestId("inbox-open-peer");
    // Within its deadline, a middle-click is left alone.
    const fresh = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    act(() => {
      link.dispatchEvent(fresh);
    });
    expect(fresh.defaultPrevented).toBe(false);
    expect(screen.getByTestId("inbox-open-peer")).toBe(link);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_001);
    try {
      const late = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
      act(() => {
        link.dispatchEvent(late);
      });
      expect(late.defaultPrevented).toBe(true);
      expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    } finally {
      clock.mockRestore();
    }
  });

  it("a focused row that vanishes while Refresh is busy hands focus to Refresh", async () => {
    await openWith([item({ artifactId: "dec_idem", type: "decision" }), item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]);
    await focusVerifiedLink("dec_idem");
    const snap = normalizeInbox({ scope: "full", ...inboxOf([item({ artifactId: "dec_other", type: "decision", sessionId: "s_o" })]) })!;
    // A read is in flight (Refresh busy) when the row disappears.
    act(() => {
      useInboxStore.setState((st) => ({ ...acceptInboxSnapshot(st, snap), loading: true }));
    });
    const refresh = screen.getByTestId("inbox-refresh");
    expect(refresh).toHaveAttribute("aria-disabled", "true");
    expect(refresh).not.toBeDisabled();
    expect(document.activeElement).toBe(refresh);
    // Busy: activating it starts no second read.
    const before = daemon.calls.filter((c) => c.startsWith("/api/inbox")).length;
    await userEvent.keyboard("{Enter}");
    expect(daemon.calls.filter((c) => c.startsWith("/api/inbox")).length).toBe(before);
    act(() => useInboxStore.setState({ loading: false }));
  });

  it("reads batched into one render (A → B → A) still retire the verification", async () => {
    const atA = [item({ artifactId: "dec_idem", type: "decision", port: 29002 })];
    const atB = [item({ artifactId: "dec_idem", type: "decision", port: 29007 })];
    await openWith(atA);
    await userEvent.click(rowOf("dec_idem"));
    await screen.findByTestId("inbox-open-peer");
    const snap = (items: ReturnType<typeof item>[]) => normalizeInbox({ scope: "full", ...inboxOf(items) })!;
    act(() => {
      useInboxStore.setState((st) => acceptInboxSnapshot(st, snap(atB)));
      useInboxStore.setState((st) => acceptInboxSnapshot(st, snap(atA)));
    });
    expect(screen.queryByTestId("inbox-open-peer")).not.toBeInTheDocument();
    expect(rowOf("dec_idem").getAttribute("data-dest")).toBe("peer");
    // A same-destination read does NOT retire a fresh verification.
    await userEvent.click(rowOf("dec_idem"));
    await screen.findByTestId("inbox-open-peer");
    act(() => {
      useInboxStore.setState((st) => acceptInboxSnapshot(st, snap(atA)));
    });
    expect(screen.getByTestId("inbox-open-peer")).toBeInTheDocument();
  });

  it("a settled local artifact neither hides nor opens another worker's item with the same short id", async () => {
    daemon.inbox = inboxOf([
      item({ artifactId: "plan_1", projectRoot: "/src/auth", projectName: "auth-service", projectHash: "aaaa0001", isSelf: true, port: 29001, sessionId: "s_worker_b" }),
    ]);
    // This tab's store holds worker A's plan_1, already approved.
    const mine = { id: "plan_1", type: "plan", status: "approved", title: "Mine", content: {}, version: 1, sessionId: "s_worker_a", createdAt: new Date().toISOString() } as unknown as Artifact;
    useArtifactStore.setState({ artifacts: [mine] });
    const focused: unknown[] = [];
    const onFocus = (e: Event) => focused.push((e as CustomEvent).detail);
    window.addEventListener("dp:focus-artifact", onFocus);
    try {
      render(<ProjectSwitcher />);
      expect((await screen.findByTestId("inbox-count")).textContent).toBe("1");
      await userEvent.click(screen.getByTestId("project-switcher"));
      const row = await screen.findByTestId("inbox-row");
      // The row is worker B's, and its link is the exact session deep link.
      expect(row.getAttribute("href")).toContain("session=s_worker_b");
      expect(row.getAttribute("href")).toContain("artifact=plan_1");
      // Clicking does not focus worker A's plan_1 in place.
      row.addEventListener("click", (e) => e.preventDefault()); // jsdom: no real navigation
      await userEvent.click(row);
      expect(focused).toEqual([]);
    } finally {
      window.removeEventListener("dp:focus-artifact", onFocus);
    }
  });

  it("without the companion credential (the VS Code webview): counts only, and a pointer to the browser", async () => {
    delete (window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken;
    daemon.inbox = inboxOf([item({ artifactId: "dec_idem", type: "decision", title: "Where should idempotency keys live?" })]);
    render(<ProjectSwitcher />);
    const badge = await screen.findByTestId("inbox-count");
    expect(badge.textContent).toBe("1");
    expect(badge.getAttribute("aria-label")).toBe("1 item needs you across your projects");
    await userEvent.click(screen.getByTestId("project-switcher"));
    expect(await screen.findByTestId("inbox-counts-only")).toHaveTextContent("Open the companion in a browser to see the details.");
    expect(screen.queryByText("Where should idempotency keys live?")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-row")).not.toBeInTheDocument();
  });
});
