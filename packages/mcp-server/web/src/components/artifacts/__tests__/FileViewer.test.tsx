import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FileViewer } from "../FileViewer";
import { setCurrentHost } from "../../../lib/api";
import { useArtifactStore } from "../../../stores/artifact";
import { useOverlayStore } from "../../../stores/overlay";
import { useToastStore } from "../../../stores/toast";

// #765 / sts-06v — exercise the real lib/api (apiBase + apiGet + safeFetch) against
// a stateful fake daemon HTTP handler instead of module-mocking ../../../lib/api.
// In the VS Code webview, the daemon origin differs from the document's origin.
const DAEMON_HOST = "localhost:29400";
const DAEMON_ORIGIN = `http://${DAEMON_HOST}`;

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function createFakeDaemonFetch() {
  const requests: RecordedRequest[] = [];
  const files: Record<string, string | "hang"> = {};
  let commentError: Error | null = null;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    requests.push({ url, method, headers });

    // Like the VS Code webview, page-relative URLs miss the daemon origin.
    if (!url.startsWith(`${DAEMON_ORIGIN}/`)) {
      return new Response("Not served by the webview origin", { status: 404 });
    }

    const parsed = new URL(url);
    if (method === "GET" && parsed.pathname === "/api/files") {
      const requestedPath = parsed.searchParams.get("path") ?? "";
      const entry = files[requestedPath];
      if (entry === "hang") {
        return new Promise<Response>(() => {});
      }
      if (typeof entry === "string") {
        return new Response(JSON.stringify({ content: entry }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "File not cached" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (method === "POST" && parsed.pathname === "/api/comments") {
      if (commentError) throw commentError;
      return new Response(JSON.stringify({ comment: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not found", { status: 404 });
  };

  return {
    fetch: fetchImpl,
    requests,
    setFile(filePath: string, content: string) {
      files[filePath] = content;
    },
    hangFile(filePath: string) {
      files[filePath] = "hang";
    },
    failCommentPost(error: Error) {
      commentError = error;
    },
    reset() {
      requests.length = 0;
      for (const key of Object.keys(files)) delete files[key];
      commentError = null;
    },
  };
}

const daemon = createFakeDaemonFetch();

beforeEach(() => {
  useArtifactStore.getState().reset();
  useToastStore.getState().dismissAll();
  daemon.reset();
  setCurrentHost(DAEMON_HOST);
  vi.stubGlobal("fetch", daemon.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setCurrentHost("");
  delete (window as unknown as { __deepPairingToken?: string }).__deepPairingToken;
  useToastStore.getState().dismissAll();
});

describe("#765 FileViewer reads from the daemon origin", () => {
  it("requests an absolute daemon URL, not a page-relative one, and forwards the bearer token", async () => {
    (window as unknown as { __deepPairingToken?: string }).__deepPairingToken = "tok_fileviewer";
    daemon.setFile("src/a b.ts", "x");
    render(<FileViewer filePath="src/a b.ts" artifactId="art_1" onClose={() => {}} />);
    await waitFor(() => expect(daemon.requests.length).toBeGreaterThan(0));
    expect(daemon.requests[0]!.url).toBe("http://localhost:29400/api/files?path=src%2Fa%20b.ts");
    expect(daemon.requests[0]!.headers["authorization"]).toBe("Bearer tok_fileviewer");
    expect(await screen.findByRole("dialog", { name: /file viewer/i })).toBeInTheDocument();
  });
});

describe("FileViewer — a11y line selection is keyboard-operable", () => {
  it("Enter on a line gutter selects that line for commenting (was mouse-only)", async () => {
    daemon.setFile("/src/x.ts", "line one\nline two\nline three");
    render(<FileViewer filePath="/src/x.ts" artifactId="art_1" onClose={() => {}} />);
    const g2 = await screen.findByRole("button", { name: /comment on line 2/i });
    expect(g2).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(g2, { key: "Enter" });
    // selection registered → the gutter is now marked selected
    expect(screen.getByRole("button", { name: /comment on line 2 \(selected\)/i })).toBeInTheDocument();
  });

  it("Shift+Enter extends the selection range (mirrors shift-click)", async () => {
    daemon.setFile("/src/x.ts", "line one\nline two\nline three\nline four");
    render(<FileViewer filePath="/src/x.ts" artifactId="art_1" onClose={() => {}} />);
    fireEvent.keyDown(await screen.findByRole("button", { name: /comment on line 1/i }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("button", { name: /comment on line 3/i }), { key: "Enter", shiftKey: true });
    // lines 1–3 are now all selected
    expect(screen.getByRole("button", { name: /comment on line 1 \(selected\)/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /comment on line 3 \(selected\)/i })).toBeInTheDocument();
  });
});

describe("FileViewer — UX4 overlay presence (suppresses global shortcuts)", () => {
  it("registers as an overlay while mounted and clears on unmount", () => {
    daemon.hangFile("/src/x.ts");
    expect(useOverlayStore.getState().count).toBe(0);
    const { unmount } = render(<FileViewer filePath="/src/x.ts" onClose={() => {}} />);
    expect(useOverlayStore.getState().count).toBeGreaterThan(0);
    unmount();
    expect(useOverlayStore.getState().count).toBe(0);
  });
});

describe("FileViewer — U3 dismissability", () => {
  it("loading branch has a Close button (a hung fetch can't trap the user) and Escape closes", async () => {
    daemon.hangFile("/src/x.ts"); // never resolves → stays loading
    const onClose = vi.fn();
    render(<FileViewer filePath="/src/x.ts" onClose={onClose} />);

    expect(screen.getByText(/loading .*x\.ts/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("loaded view is a labelled dialog and the backdrop dismisses it", async () => {
    daemon.setFile("/src/x.ts", "line1\nline2");
    const onClose = vi.fn();
    const { container } = render(<FileViewer filePath="/src/x.ts" onClose={onClose} />);

    const dialog = await screen.findByRole("dialog", { name: /file viewer/i });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    // clicking the backdrop (outermost fixed overlay) closes; clicking the panel does not
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector(".fixed.inset-0")!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("U4 — a failed comment submit re-enables the composer and keeps the text (not stuck-disabled)", async () => {
    daemon.setFile("/src/x.ts", "alpha\nbeta\ngamma");
    daemon.failCommentPost(new TypeError("network"));
    render(<FileViewer filePath="/src/x.ts" artifactId="art_1" onClose={() => {}} />);

    await screen.findByRole("dialog", { name: /file viewer/i });
    fireEvent.click(screen.getByText("1")); // select line 1 via its gutter number
    const input = await screen.findByPlaceholderText(/add your comment/i);
    await userEvent.type(input, "why this?");
    const btn = screen.getByRole("button", { name: "Comment" });
    await userEvent.click(btn);

    // pre-U4 `submitting` stayed true forever; now it re-enables + keeps the text
    await waitFor(() => expect(screen.getByRole("button", { name: "Comment" })).not.toBeDisabled());
    expect(daemon.requests.some((r) => r.method === "POST" && r.url === "http://localhost:29400/api/comments")).toBe(true);
    expect((screen.getByPlaceholderText(/add your comment/i) as HTMLInputElement).value).toBe("why this?");
  });
});
