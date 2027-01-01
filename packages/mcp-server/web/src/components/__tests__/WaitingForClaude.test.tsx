import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WaitingForClaude } from "../WaitingForClaude";
import { useConnectionStore } from "../../stores/connection";

const STANDALONE_SID = "review_abcdef12_11111111-2222-4333-8444-555555555555";

beforeEach(() => {
  try { localStorage.clear(); } catch {}
});

afterEach(() => {
  useConnectionStore.setState({ sessionId: null, reviewEnded: null, activeSessions: [] } as never);
  vi.restoreAllMocks();
});

describe("WaitingForClaude", () => {
  it("renders the heading and a 'try this' suggestion even before daemon-info loads", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {}))); // never resolves
    render(<WaitingForClaude />);
    expect(screen.getByRole("status", { name: /waiting for claude/i })).toBeInTheDocument();
    expect(screen.getByText(/try this/i)).toBeInTheDocument();
    // Suggestion text is randomized from a fixed list — just check one is rendered.
    const code = screen.getByRole("status").querySelector("code");
    expect(code?.textContent?.length ?? 0).toBeGreaterThan(10);
  });

  it("surfaces daemon PID + projectRoot once /api/daemon-info loads", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        pid: 12345,
        projectRoot: "/home/user/important-project",
        startedAt: "2026-04-20T10:00:00Z",
      }),
    }));
    render(<WaitingForClaude />);
    await waitFor(() => expect(screen.getByText(/PID 12345/)).toBeInTheDocument());
    expect(screen.getByText(/\/home\/user\/important-project/)).toBeInTheDocument();
    expect(screen.getByText(/wrong project\?/i)).toBeInTheDocument();
    // III9 — npx-deeppairing was the broken-out-of-the-box command. The
    // panel now points at the linked CLI (`deeppairing doctor`) with
    // the by-path fallback inline.
    expect(screen.getByText(/deeppairing doctor/i)).toBeInTheDocument();
    expect(screen.getByText(/wrong project\?/i).textContent).toContain("(or node packages/mcp-server/dist/cli/init.js doctor)");
    expect(screen.getByText(/wrong project\?/i).textContent).not.toContain("(ornode");
  });

  it("uses agent-neutral copy for standalone review sessions", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    useConnectionStore.setState({ sessionId: STANDALONE_SID, activeSessions: [] } as never);

    const { rerender } = render(<WaitingForClaude />);
    const status = screen.getByRole("status", { name: "Waiting for your agent" });
    expect(status).toBeInTheDocument();
    expect(status.textContent).toMatch(/deepPairing CLI/);
    expect(status.textContent).not.toMatch(/Claude Code/);

    rerender(<WaitingForClaude variant="drafting" />);
    const draftingStatus = screen.getByRole("status", { name: "Agent is connected" });
    expect(draftingStatus).toBeInTheDocument();
    expect(draftingStatus.textContent).not.toMatch(/Claude|message it below/);
  });

  it("shows a version-pinned npx doctor command for standalone sessions", async () => {
    useConnectionStore.setState({ sessionId: STANDALONE_SID, activeSessions: [] } as never);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        pid: 12345,
        projectRoot: "/home/user/important-project",
        startedAt: "2026-04-20T10:00:00Z",
        version: "0.1.91",
      }),
    }));
    render(<WaitingForClaude />);
    const hint = await screen.findByText(/wrong project\?/i);
    expect(hint.textContent).toContain("npx -y -p @deeppairing/mcp-server@0.1.91 deeppairing doctor");
    expect(hint.textContent).not.toContain("node packages/mcp-server/dist/cli/init.js doctor");
  });

  it("falls back to unpinned npx doctor when standalone daemon-info omits version", async () => {
    useConnectionStore.setState({ sessionId: STANDALONE_SID, activeSessions: [] } as never);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        pid: 12345,
        projectRoot: "/home/user/important-project",
        startedAt: "2026-04-20T10:00:00Z",
      }),
    }));
    render(<WaitingForClaude />);
    const hint = await screen.findByText(/wrong project\?/i);
    expect(hint.textContent).toContain("npx -y deeppairing doctor");
    expect(hint.textContent).not.toContain("@undefined");
  });

  it("doesn't surface the PID block when daemon-info fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    render(<WaitingForClaude />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/PID/i)).not.toBeInTheDocument();
    // Primary content still renders
    expect(screen.getByRole("status", { name: /waiting for claude/i })).toBeInTheDocument();
  });

  describe("learn-more walkthrough (Q2)", () => {
    it("hides the walkthrough cards by default", () => {
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
      render(<WaitingForClaude />);
      expect(screen.getByRole("button", { name: /what is deepPairing/i })).toBeInTheDocument();
      expect(screen.queryByText(/watch it think/i)).not.toBeInTheDocument();
    });

    it("reveals the 3-card walkthrough when expanded", async () => {
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
      render(<WaitingForClaude />);
      await userEvent.click(screen.getByRole("button", { name: /what is deepPairing/i }));
      expect(screen.getByText(/watch it think/i)).toBeInTheDocument();
      expect(screen.getByText(/ask why, anywhere/i)).toBeInTheDocument();
      expect(screen.getByText(/memory that works for you/i)).toBeInTheDocument();
    });

    it("persists the expanded state across remounts via localStorage", async () => {
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
      const first = render(<WaitingForClaude />);
      await userEvent.click(screen.getByRole("button", { name: /what is deepPairing/i }));
      first.unmount();
      render(<WaitingForClaude />);
      // Second mount remembers the open state — cards render immediately.
      expect(screen.getByText(/watch it think/i)).toBeInTheDocument();
    });
  });
});
