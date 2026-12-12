// @vitest-environment happy-dom
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_REVIEW_BOOTSTRAP_JS, REMOTE_REVIEW_SHELL_HTML } from "../shell.js";

const INVITATION = "a".repeat(32) + "." + "b".repeat(64);
const sameOriginOptions = {
  mode: "same-origin",
  credentials: "same-origin",
  cache: "no-store",
  redirect: "error",
  referrerPolicy: "no-referrer",
};

const timeoutSignal = {};
const snapshotOptions = { ...sameOriginOptions, signal: timeoutSignal };

function openShell(hash: string) {
  const windowEvents = new EventTarget();
  const clearInterval = vi.fn();
  const setInterval = vi.fn<(callback: () => Promise<void>, interval: number) => number>()
    .mockReturnValue(1);
  const replaceState = vi.fn();
  const fetch = vi.fn();
  const run = (): Promise<void> => runInNewContext(REMOTE_REVIEW_BOOTSTRAP_JS, {
    document,
    AbortSignal: { timeout: () => timeoutSignal },
    window: {
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
      setInterval,
      clearInterval,
      location: { hash, pathname: "/remote/" },
      history: { replaceState },
    },
    fetch,
  });

  return { run, replaceState, fetch, setInterval, clearInterval, windowEvents };
}

describe("remote review shell", () => {
  beforeEach(() => {
    const shell = new DOMParser().parseFromString(REMOTE_REVIEW_SHELL_HTML, "text/html");
    document.body.replaceChildren(...shell.body.childNodes);
  });

  it("loads a single same-origin bootstrap and clears the fragment before redeem", async () => {
    const shell = new DOMParser().parseFromString(REMOTE_REVIEW_SHELL_HTML, "text/html");
    expect([...shell.scripts].map((script) => script.getAttribute("src"))).toEqual(["/remote/bootstrap.js"]);

    const { run, fetch, replaceState } = openShell("#invite=" + INVITATION);
    fetch.mockImplementationOnce(() => {
      expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/remote/");
      return Promise.resolve({ ok: true });
    });
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artifacts: [{
          title: "<em>Review title</em>",
          type: "page",
          status: "draft",
          excerpt: "<strong>Review excerpt</strong>",
        }],
        truncated: false,
      }),
    });

    await run();
    expect(fetch.mock.calls).toEqual([
      ["/remote/redeem", {
        ...sameOriginOptions,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitation: INVITATION }),
      }],
      ["/remote/snapshot", snapshotOptions],
    ]);
    expect(document.querySelector("article h2")?.textContent).toBe("<em>Review title</em>");
    expect(document.querySelector("article p:last-child")?.textContent).toBe("<strong>Review excerpt</strong>");
    expect(document.querySelector("article em, article strong")).toBeNull();
  });

  it("clears an invalid fragment without fetching", async () => {
    const { run, fetch, replaceState } = openShell("#invalid");
    await run();
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/remote/");
    expect(fetch).not.toHaveBeenCalled();
    expect(document.getElementById("review-status")?.textContent).toContain("invalid");
  });

  it("reads an existing grant without redeem and explains a revoked grant", async () => {
    const { run, fetch, replaceState } = openShell("");
    fetch.mockResolvedValueOnce({ ok: false, status: 410 });
    await run();
    expect(replaceState).not.toHaveBeenCalled();
    expect(fetch.mock.calls).toEqual([["/remote/snapshot", snapshotOptions]]);
    expect(document.getElementById("review-status")?.textContent).toContain("expired or is unavailable");
    expect(document.querySelector("article")).toBeNull();
  });


  it.each([401, 403, 410])("clears an already-rendered review when a recheck returns %i", async (status) => {
    const { run, fetch, setInterval, clearInterval, windowEvents } = openShell("");
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artifacts: [{ title: "Visible review", type: "page", status: "draft" }],
        truncated: false,
      }),
    });

    await run();
    expect(document.querySelector("article h2")?.textContent).toBe("Visible review");
    expect(setInterval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 30000);
    const recheck = setInterval.mock.calls[0]![0];

    let finishRequest: (response: { ok: boolean; status: number }) => void = () => {};
    fetch.mockReturnValueOnce(new Promise((resolve) => { finishRequest = resolve; }));
    const pending = recheck();
    windowEvents.dispatchEvent(new Event("focus"));
    expect(fetch).toHaveBeenCalledTimes(2);

    finishRequest({ ok: false, status });
    await pending;
    expect(fetch.mock.calls[1]).toEqual(["/remote/snapshot", snapshotOptions]);
    expect(document.querySelector("article")).toBeNull();
    expect(document.getElementById("review-status")?.textContent).toContain("expired or is unavailable");
    expect(clearInterval).toHaveBeenCalledWith(1);
  });


  it.each([
    ["unavailable response", async () => ({ ok: false, status: 404 })],
    ["failed request", async () => { throw new Error("request failed"); }],
    ["invalid JSON", async () => ({ ok: true, json: async () => { throw new Error("invalid JSON"); } })],
  ] as const)("clears the snapshot and retries after an %s", async (_failure, fail) => {
    const { run, fetch, setInterval, clearInterval } = openShell("");
    const available = {
      ok: true,
      json: async () => ({
        artifacts: [{ title: "Visible review", type: "page", status: "draft" }],
        truncated: false,
      }),
    };
    fetch.mockResolvedValueOnce(available).mockImplementationOnce(fail).mockResolvedValueOnce(available);

    await run();
    expect(document.querySelector("article h2")?.textContent).toBe("Visible review");
    const recheck = setInterval.mock.calls[0]![0];
    await recheck();
    expect(document.querySelector("article")).toBeNull();
    expect(document.getElementById("review-status")?.textContent).toContain("The review is unavailable");
    expect(clearInterval).not.toHaveBeenCalled();

    await recheck();
    expect(document.querySelector("article h2")?.textContent).toBe("Visible review");
  });
});
