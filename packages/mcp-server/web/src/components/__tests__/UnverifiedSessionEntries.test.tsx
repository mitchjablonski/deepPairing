/**
 * #711 — damaged-marker standalone reviews: the store keeps the catalog's
 * `unverifiedSessions`, and the session bar shows each as a read-only entry
 * that opens history, never as a live-selectable session tab.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../../App";
import { UnverifiedSessionEntries } from "../UnverifiedSessionEntries";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";

const DAMAGED = "standalone-proj-0123456789abcdef";
const LIVE = { sessionId: "s-live", title: "Live work", project: "proj", artifactCount: 0, live: true };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fake daemon: the catalog plus the read-only history route. */
function fakeDaemon(catalog: unknown) {
  const requests: string[] = [];
  const fetchFake = (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/api/active-sessions")) return Promise.resolve(json(catalog));
    if (url.endsWith(`/api/sessions/${DAMAGED}`)) {
      return Promise.resolve(json({ sessionId: DAMAGED, artifacts: [], comments: [], decisions: [] }));
    }
    if (url.includes(`/api/sessions/${DAMAGED}/annotations`)) return Promise.resolve(json({ annotations: [] }));
    return Promise.resolve(json({}));
  };
  vi.stubGlobal("fetch", fetchFake);
  return requests;
}

afterEach(() => {
  if (useReplayStore.getState().active) useReplayStore.getState().exitReplay();
  useConnectionStore.setState({ unverifiedSessions: [], activeSessions: [] } as never);
  vi.unstubAllGlobals();
});

describe("#711 unverified sessions", () => {
  it("refreshSessions keeps unverifiedSessions and clears them when the catalog drops them", async () => {
    fakeDaemon({ sessions: [LIVE], unverifiedSessions: [{ sessionId: DAMAGED, code: "session_marker_invalid" }] });
    expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
    expect(useConnectionStore.getState().unverifiedSessions).toEqual([{ sessionId: DAMAGED, code: "session_marker_invalid" }]);
    expect(useConnectionStore.getState().activeSessions.map((s) => s.sessionId)).toEqual(["s-live"]);

    const before = useConnectionStore.getState().unverifiedSessions;
    await useConnectionStore.getState().refreshSessions();
    // Equality bail: an unchanged list keeps its identity across polls.
    expect(useConnectionStore.getState().unverifiedSessions).toBe(before);

    fakeDaemon({ sessions: [LIVE] });
    await useConnectionStore.getState().refreshSessions();
    expect(useConnectionStore.getState().unverifiedSessions).toEqual([]);
  });

  it("renders a labelled read-only entry whose only action opens history, never switchSession", async () => {
    const requests = fakeDaemon({ sessions: [] });
    const switchSession = vi.fn();
    useConnectionStore.setState({ unverifiedSessions: [{ sessionId: DAMAGED, code: "session_marker_invalid" }], switchSession } as never);
    render(<UnverifiedSessionEntries />);
    const entry = screen.getByRole("group", { name: `Review ${DAMAGED}: End record damaged` });
    expect(entry.textContent).toMatch(/End record damaged/);
    expect(entry).toHaveAccessibleDescription(/open history read-only, or run doctor/);
    // The entry itself is not a button; its single control opens history.
    expect(entry.tagName).not.toBe("BUTTON");
    const buttons = within(entry).getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName(`Open read-only history of review ${DAMAGED}`);

    await act(async () => { fireEvent.click(buttons[0]!); });
    await waitFor(() => expect(useReplayStore.getState().active).toBe(true));
    expect(requests.some((u) => u.endsWith(`/api/sessions/${DAMAGED}`))).toBe(true);
    expect(switchSession).not.toHaveBeenCalled();
    expect(useConnectionStore.getState().sessionId).not.toBe(DAMAGED);
  });

  it("App's session bar shows the entry next to live tabs, not as one", async () => {
    fakeDaemon({ sessions: [LIVE], unverifiedSessions: [{ sessionId: DAMAGED, code: "session_marker_invalid" }] });
    useArtifactStore.getState().reset();
    useConnectionStore.setState({
      connected: true, hydrated: true, sessionId: "s-live",
      activeSessions: [LIVE], unverifiedSessions: [{ sessionId: DAMAGED, code: "session_marker_invalid" }],
    } as never);
    render(<App />);
    const nav = screen.getByRole("navigation", { name: "Sessions" });
    expect(within(nav).getByTestId("unverified-session").getAttribute("data-session-id")).toBe(DAMAGED);
    // No session-tab button carries the damaged id.
    const tabs = within(nav).getAllByRole("button").filter((b) => b.getAttribute("title")?.startsWith(DAMAGED));
    expect(tabs).toEqual([]);
    expect(within(nav).getByRole("button", { name: /Live work/ })).toBeInTheDocument();
  });
});
