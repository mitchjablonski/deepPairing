/**
 * Q5 — "Share as page (.html)" in the export menu. It DOWNLOADS a file rather
 * than copying markdown to the clipboard (a page is a document you send, not
 * text you paste), and the include-code checkbox rides the request.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ExportMenu, filenameFromDisposition, setExportRendererForTests } from "../ExportMenu";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { OFFLINE_ACT_REASON } from "../../hooks/useOfflineReason";
import { getCurrentHost, setCurrentHost } from "../../lib/api";
import { DIAGRAM_SNAPSHOT_MAX_KEY_CHARS, diagramSnapshotKey } from "@deeppairing/shared";

const fetchMock = vi.fn();

/** A response whose headers behave like a real Headers object — R3 reads two
 *  of them (the filename and the secret warning). */
function fakeResponse(headers: Record<string, string> = {}, over: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    text: async () => "# md",
    blob: async () => new Blob(["<!doctype html>"], { type: "text/html" }),
    ...over,
  };
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    fakeResponse({ "Content-Disposition": 'attachment; filename="session-s_queue-2026-08-21.html"' }),
  );
  // jsdom implements neither of these.
  (URL as any).createObjectURL = vi.fn(() => "blob:fake");
  (URL as any).revokeObjectURL = vi.fn();
});

function openMenu() {
  render(<ExportMenu />);
  fireEvent.click(screen.getByRole("button", { name: /export/i }));
}

describe("ExportMenu — share as page", () => {
  it("offers the shareable page alongside the six markdown formats", () => {
    openMenu();
    expect(screen.getByText("Share as page (.html)")).toBeTruthy();
    expect(screen.getByText("Full Report")).toBeTruthy();
    expect(screen.getByText("Learnings")).toBeTruthy();
  });

  it("downloads from /api/export.html with code included by default", async () => {
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain("/api/export.html");
    expect(url).toContain("includeCode=1");
    expect((URL as any).createObjectURL).toHaveBeenCalled();
  });

  it("drops the code bodies when the checkbox is cleared", async () => {
    openMenu();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]![0])).toContain("includeCode=0");
  });

  // F7 — the old catch opened the same URL in a new tab, which CANNOT work
  // (II2 fail-closes /api/* without X-Project-Hash, which a plain navigation
  // never sends) — it just produced a 403 JSON page. Say what happened.
  it("surfaces an honest error instead of opening a tab that would 403", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    fetchMock.mockResolvedValueOnce(fakeResponse({}, { ok: false, status: 409 }));
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
    expect(screen.getByRole("status").textContent).toMatch(/daemon/i);
    expect(openSpy).not.toHaveBeenCalled();
  });

  // R3 — the download used to be hardcoded "deeppairing-session.html", so every
  // page a human ever downloaded had the same name and the second export
  // overwrote the first. The server already computes a session-stamped name.
  it("uses the server's session-stamped filename", async () => {
    const anchors: HTMLAnchorElement[] = [];
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "a") anchors.push(el as HTMLAnchorElement);
      return el;
    });
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(anchors.length).toBeGreaterThan(0));
    expect(anchors[0]!.download).toBe("session-s_queue-2026-08-21.html");
    vi.restoreAllMocks();
  });

  it("parses the disposition defensively, and never lets it escape the folder", () => {
    expect(filenameFromDisposition('attachment; filename="session-a-2026-08-21.html"')).toBe(
      "session-a-2026-08-21.html",
    );
    expect(filenameFromDisposition("attachment; filename*=UTF-8''session-b-2026-08-21.html")).toBe(
      "session-b-2026-08-21.html",
    );
    const traversal = filenameFromDisposition('attachment; filename="../../etc/evil.html"');
    expect(traversal).not.toContain("/");
    expect(traversal.startsWith(".")).toBe(false);
    expect(traversal).toBe("_.._etc_evil.html");
    expect(filenameFromDisposition(null)).toBe("deeppairing-session.html");
    expect(filenameFromDisposition("attachment")).toBe("deeppairing-session.html");
    expect(filenameFromDisposition('attachment; filename="notes.txt"')).toBe("deeppairing-session.html");
  });

  // R3 — the MCP tool and the CLI have warned since F6; this menu is the
  // surface with a person behind it, and it was the silent one.
  it("relays the daemon's secret warning as a dismissible alert — without blocking the download", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse({
        "Content-Disposition": 'attachment; filename="session-s_queue-2026-08-21.html"',
        "X-DeepPairing-Secret-Warning": "Possible secret in this page - review before sharing: AWS access key id in research.findings[0].evidence[0].snippet",
      }),
    );
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("AWS access key id");
    // Warn-only: the file downloaded exactly as before.
    expect((URL as any).createObjectURL).toHaveBeenCalled();
    fireEvent.click(screen.getByText("Dismiss"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("shows no alert for a clean export", async () => {
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect((URL as any).createObjectURL).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still copies markdown for the other formats", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    openMenu();
    fireEvent.click(screen.getByText("Full Report"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("# md"));
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/export?format=full");
  });
});

describe("ExportMenu — share as page carries diagram snapshots (#836)", () => {
  const SOURCE = "flowchart TD\n  A --> B";
  beforeEach(() => {
    useArtifactStore.getState().reset();
    useArtifactStore.setState({
      artifacts: [{ id: "a1", type: "plan", title: "P", content: { steps: [], visuals: [{ id: "v1", kind: "diagram", source: SOURCE }] } }] as any,
    });
  });

  it("POSTs the rendered SVGs keyed by artifact + visual + source", async () => {
    const seen: string[] = [];
    setExportRendererForTests((id, source, theme) => {
      seen.push(theme);
      return Promise.resolve(`<svg id="${id}"><text>${source.length}</text></svg>`);
    });
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/api/export.html?includeCode=1");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.includeCode).toBe(true);
    expect(Object.keys(body.renderedDiagrams)).toEqual([diagramSnapshotKey("a1", "v1", SOURCE)]);
    expect(seen).toEqual(["light"]);
  });

  it("sends no snapshots when code is excluded", async () => {
    const seen: string[] = [];
    setExportRendererForTests((id) => { seen.push(id); return Promise.resolve("<svg></svg>"); });
    openMenu();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ includeCode: false, renderedDiagrams: {} });
    expect(seen).toEqual([]);
  });

  it("still downloads, without snapshots, when the renderer fails", async () => {
    setExportRendererForTests(() => Promise.reject(new Error("renderer unavailable")));
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ includeCode: true, renderedDiagrams: {} });
    await waitFor(() => expect((URL as any).createObjectURL).toHaveBeenCalled());
  });
});

describe("ExportMenu — share as page is offline-gated (#836)", () => {
  it("disables Share as page with the offline reason while the tab is disconnected, and re-enables on reconnect", async () => {
    const graceBefore = useConnectionGraceStore.getState();
    const connBefore = useConnectionStore.getState();
    try {
      openMenu();
      act(() => {
        useConnectionGraceStore.setState({ everConnected: true } as never);
        useConnectionStore.setState({ connected: false } as never);
      });
      const share = screen.getByText("Share as page (.html)").closest("button")!;
      expect(share).toBeDisabled();
      expect(share.getAttribute("title")).toBe(OFFLINE_ACT_REASON);
      fireEvent.click(share);
      await Promise.resolve();
      expect(fetchMock).not.toHaveBeenCalled();

      act(() => useConnectionStore.setState({ connected: true } as never));
      expect(share).not.toBeDisabled();
      expect(share.getAttribute("title")).toBeNull();
    } finally {
      act(() => {
        useConnectionGraceStore.setState(graceBefore as never);
        useConnectionStore.setState(connBefore as never);
      });
    }
  });
});

describe("ExportMenu — the export is pinned to the binding at the click (#836 review)", () => {
  const SRC_A = "flowchart TD\n  A1 --> A2";
  const SRC_B = "flowchart TD\n  B1 --> B2";
  const KEY_A = diagramSnapshotKey("a1", "v1", SRC_A);
  let hostBefore: string;
  let connBefore: ReturnType<typeof useConnectionStore.getState>;

  /** A renderer whose renders resolve only when the test says so. */
  function deferredRenderer() {
    const pending: Array<{ source: string; resolve: (svg: string) => void }> = [];
    setExportRendererForTests((id, source) => new Promise<string>((resolve) => pending.push({ source, resolve: () => resolve(`<svg id="${id}"><text>x</text></svg>`) })));
    return pending;
  }

  beforeEach(() => {
    hostBefore = getCurrentHost();
    connBefore = useConnectionStore.getState();
    setCurrentHost("127.0.0.1:4101");
    // sessionHeaders() reads the binding through this window seam, which the
    // test setup clears after every test.
    (window as any).__dpConnectionStore = { getState: () => useConnectionStore.getState() };
    useConnectionStore.setState({ sessionId: "sA", projectHash: "hashA" } as never);
    useArtifactStore.getState().reset();
    useArtifactStore.setState({
      artifacts: [
        { id: "a1", sessionId: "sA", type: "plan", title: "A", content: { steps: [], visuals: [{ id: "v1", kind: "diagram", source: SRC_A }] } },
        { id: "b1", sessionId: "sB", type: "plan", title: "B", content: { steps: [], visuals: [{ id: "v1", kind: "diagram", source: SRC_B }] } },
      ] as any,
    });
  });

  afterEach(() => {
    setCurrentHost(hostBefore);
    useConnectionStore.setState(connBefore as never);
  });

  async function startExport() {
    const pending = deferredRenderer();
    openMenu();
    fireEvent.click(screen.getByText("Share as page (.html)"));
    await waitFor(() => expect(pending.length).toBe(1));
    return pending;
  }

  function expectPinnedToA(call: unknown[]) {
    const [url, init] = call as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(String(url).startsWith("http://127.0.0.1:4101/api/export.html")).toBe(true);
    expect(init.method).toBe("POST");
    expect(init.headers["X-Session-Id"]).toBe("sA");
    expect(init.headers["X-Project-Hash"]).toBe("hashA");
    expect(Object.keys(JSON.parse(init.body).renderedDiagrams)).toEqual([KEY_A]);
  }

  it("collects only the exported session's diagrams (All view)", async () => {
    const pending = await startExport();
    expect(pending.map((p) => p.source)).toEqual([SRC_A]);
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expectPinnedToA(fetchMock.mock.calls[0]!);
  });

  it("a same-daemon session switch A → B mid-render still exports A, with A's headers and A's snapshot", async () => {
    const pending = await startExport();
    act(() => {
      useConnectionStore.setState({ sessionId: "sB" } as never);
      useArtifactStore.setState({ artifacts: [] });
    });
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expectPinnedToA(fetchMock.mock.calls[0]!);
  });

  it("an away-and-back switch (A → B → A) is still one export of A", async () => {
    const pending = await startExport();
    act(() => useConnectionStore.setState({ sessionId: "sB" } as never));
    act(() => useConnectionStore.setState({ sessionId: "sA" } as never));
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expectPinnedToA(fetchMock.mock.calls[0]!);
  });

  it("a project switch mid-render still exports to the original daemon with its credentials", async () => {
    const pending = await startExport();
    act(() => {
      setCurrentHost("127.0.0.1:4202");
      useConnectionStore.setState({ sessionId: "sOther", projectHash: "hashOther" } as never);
    });
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expectPinnedToA(fetchMock.mock.calls[0]!);
  });

  it("a diagram with a valid but overlong visual id is skipped; the page still downloads", async () => {
    const longId = "v".repeat(DIAGRAM_SNAPSHOT_MAX_KEY_CHARS);
    useArtifactStore.setState({
      artifacts: [
        { id: "a1", sessionId: "sA", type: "plan", title: "A", content: { steps: [], visuals: [
          { id: longId, kind: "diagram", source: "flowchart TD\n  L --> M" },
          { id: "v1", kind: "diagram", source: SRC_A },
        ] } },
      ] as any,
    });
    const pending = await startExport();
    expect(pending.map((p) => p.source)).toEqual([SRC_A]);
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expectPinnedToA(fetchMock.mock.calls[0]!);
    await waitFor(() => expect((URL as any).createObjectURL).toHaveBeenCalled());
  });

  it("a 413 still downloads: the export is retried source-only", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(fakeResponse({}, { ok: false, status: 413 }))
      .mockResolvedValueOnce(fakeResponse({ "Content-Disposition": 'attachment; filename="p.html"' }));
    const pending = await startExport();
    pending[0]!.resolve("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const retry = fetchMock.mock.calls[1]! as [string, { headers: Record<string, string>; body: string }];
    expect(retry[1].headers["X-Session-Id"]).toBe("sA");
    expect(JSON.parse(retry[1].body)).toEqual({ includeCode: true, renderedDiagrams: {} });
    await waitFor(() => expect((URL as any).createObjectURL).toHaveBeenCalled());
  });
});
