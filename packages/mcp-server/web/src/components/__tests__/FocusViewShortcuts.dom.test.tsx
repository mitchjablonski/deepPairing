/**
 * #838 (Sol P3 4) — App's global keyboard handler in the focus view: only the
 * shortcuts whose surface is rendered apply (a/r on the visible item). j/k/n
 * never move the selection off the focused item; palette, settings, help and
 * ask don't consume keys.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, fireEvent, screen, act } from "@testing-library/react";
import App from "../../App";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";
import { useOverlayStore } from "../../stores/overlay";

const art = (id: string, type = "research", content: Record<string, unknown> = { summary: "s", findings: [] }) =>
  ({
    id, sessionId: "s1", type, version: 1, parentId: null, title: `Title ${id}`, status: "draft", content,
    agentReasoning: null, createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
  }) as any;

let before: string;
beforeEach(() => {
  before = window.location.href;
  window.history.replaceState(null, "", "/?session=s1&artifact=a2&view=focus");
  vi.stubGlobal("fetch", async () =>
    new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
  useArtifactStore.getState().reset();
  useReplayStore.setState({ active: false, sessionId: null } as any);
  useOverlayStore.setState({ count: 0 });
  useArtifactStore.setState({ artifacts: [art("a1"), art("a2"), art("a3")], selectedArtifactId: null });
  useConnectionStore.setState({ connected: true, hydrated: true, hydratedBinding: null, sessionId: "s1", reviewEnded: null } as any);
});
afterEach(() => {
  window.history.replaceState(null, "", before);
  vi.unstubAllGlobals();
});

describe("#838 — focus view keyboard", () => {
  it("navigation shortcuts never move the selection off the focused item", async () => {
    render(<App />);
    await screen.findByTestId("focus-view");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a2");
    for (const key of ["j", "j", "k", "n", "N"]) {
      fireEvent.keyDown(document, { key });
      expect(useArtifactStore.getState().selectedArtifactId).toBe("a2");
    }
  });

  it("palette, settings, help and ask don't open (their surfaces aren't rendered)", async () => {
    render(<App />);
    await screen.findByTestId("focus-view");
    for (const init of [{ key: "k", metaKey: true }, { key: ",", ctrlKey: true }, { key: "?" }, { key: "q" }]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      document.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("a / r drive the visible item's review panel", async () => {
    const seen: Array<{ artifactId: string; action: string }> = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener("dp:artifact-shortcut", listener);
    try {
      render(<App />);
      await screen.findByTestId("focus-view");
      fireEvent.keyDown(document, { key: "a" });
      fireEvent.keyDown(document, { key: "r" });
      expect(seen).toEqual([{ artifactId: "a2", action: "approve" }, { artifactId: "a2", action: "revise" }]);
    } finally {
      window.removeEventListener("dp:artifact-shortcut", listener);
    }
  });

  it("an open dialog owns the keys: a / r never reach the review controls behind it", async () => {
    const seen: unknown[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener("dp:artifact-shortcut", listener);
    try {
      render(<App />);
      await screen.findByTestId("focus-view");
      act(() => { useOverlayStore.getState().inc(); }); // a dialog is open (useModal / useOverlayPresence)
      fireEvent.keyDown(document, { key: "a" });
      fireEvent.keyDown(document, { key: "r" });
      expect(seen).toEqual([]);
      act(() => { useOverlayStore.getState().dec(); });
      fireEvent.keyDown(document, { key: "a" });
      expect(seen).toEqual([{ artifactId: "a2", action: "approve" }]);
    } finally {
      window.removeEventListener("dp:artifact-shortcut", listener);
    }
  });
});
