import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectSwitcher } from "../ProjectSwitcher";
import { setCurrentHost } from "../../lib/api";
import { useInboxStore } from "../../stores/inbox";
import { useArtifactStore } from "../../stores/artifact";
import type { Artifact } from "@deeppairing/shared";

/**
 * #848 — the switcher is the cross-project inbox (variant A). A FAKE daemon
 * answers the two reads it makes (/api/projects, /api/inbox) from in-memory
 * state the test can change, the way a real daemon's answers change.
 */
interface FakeDaemon {
  projects: unknown[];
  inbox: unknown;
  calls: string[];
}

function installFakeDaemon(state: FakeDaemon): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost:29001");
    state.calls.push(url.pathname + url.search);
    const body =
      url.pathname === "/api/projects" ? { projects: state.projects }
      : url.pathname === "/api/inbox" ? state.inbox
      : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}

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
  daemon = { projects, inbox: inboxOf([]), calls: [] };
  installFakeDaemon(daemon);
});
afterEach(() => {
  vi.unstubAllGlobals();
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

    const blocking = within(panel).getByRole("region", { name: "Blocking an agent" });
    const rows = within(blocking).getAllByTestId("inbox-row");
    expect(rows.map((r) => r.getAttribute("data-artifact-id"))).toEqual(["dec_idem", "plan_ttl"]);
    expect(within(rows[0]!).getByText("Pick an option")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("high stakes")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("api-agent")).toBeInTheDocument();

    // Another project: a real link in a new, isolated tab, at the focus view.
    expect(rows[0]!.tagName).toBe("A");
    expect(rows[0]!.getAttribute("target")).toBe("_blank");
    expect(rows[0]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(rows[0]!.getAttribute("href")).toBe(
      "http://localhost:29002/?session=s_bill&artifact=dec_idem&view=focus&project=bbbb0002",
    );
    // This project: in place.
    expect(rows[1]!.getAttribute("data-dest")).toBe("here");
    expect(rows[1]!.getAttribute("target")).toBeNull();

    const review = within(panel).getByRole("region", { name: "Review when you can" });
    // A live peer whose daemon can't confirm the link: listed, not linked.
    const unverified = within(review).getByTestId("inbox-row");
    expect(unverified.tagName).toBe("DIV");
    expect(unverified.getAttribute("data-dest")).toBe("unverified");
    expect(within(unverified).getByText(/its daemon can't confirm a direct link/)).toBeInTheDocument();

    const offline = within(panel).getByRole("region", { name: "Offline projects" });
    const off = within(offline).getByTestId("inbox-row");
    expect(off.tagName).toBe("DIV");
    expect(off.getAttribute("aria-disabled")).toBe("true");
    expect(within(off).getByText(/start Claude Code in docs-site/)).toBeInTheDocument();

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
      item({ artifactId: "plan_ttl", projectRoot: "/src/auth", projectName: "auth-service", isSelf: true, port: 29001 }),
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
    expect(screen.getByTestId("inbox-empty")).toHaveTextContent("3 projects, 4 sessions checked · 1 offline");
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
    daemon.inbox = inboxOf([item({ artifactId: "off", live: false, port: undefined })]);
    render(<ProjectSwitcher />);
    expect(await screen.findByTestId("project-switcher")).toBeInTheDocument();
    // Offline work is listed, but not counted: nothing there can take an answer.
    expect(screen.queryByTestId("inbox-count")).not.toBeInTheDocument();
  });
});
