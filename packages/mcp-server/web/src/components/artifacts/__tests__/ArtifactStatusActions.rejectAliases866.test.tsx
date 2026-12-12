/**
 * #866 slice 2 — "Other names for this? (optional)" at the reject step.
 * A fake daemon (a plain fetch function recording the requests and answering
 * like the status route) — no mocks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Artifact } from "@deeppairing/shared";
import { ArtifactStatusActions, splitRejectAliases } from "../ArtifactStatusActions";
import { useArtifactStore } from "../../../stores/artifact";
import { useConnectionStore } from "../../../stores/connection";
import { useToastStore } from "../../../stores/toast";

function artifact(): Artifact {
  return {
    id: "art_x", sessionId: "s1", type: "plan", version: 1, parentId: null,
    title: "Keep config in a global object", status: "draft", content: { steps: [] }, agentReasoning: null,
    createdAt: "2026-12-12T10:00:00.000Z", updatedAt: "2026-12-12T10:00:00.000Z",
  };
}

interface Sent { url: string; body: Record<string, unknown> | null }
let sent: Sent[] = [];
let statusReply: Record<string, unknown> = { status: "updated", artifactId: "art_x" };

async function fakeDaemon(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  sent.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  if (url.includes("/status")) return new Response(JSON.stringify(statusReply), { status: 200, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify({ id: "cmt_1" }), { status: 200, headers: { "Content-Type": "application/json" } });
}

const statusBodies = () => sent.filter((s) => s.url.includes("/status")).map((s) => s.body!);

beforeEach(() => {
  sent = [];
  statusReply = { status: "updated", artifactId: "art_x" };
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ artifacts: [artifact()] });
  useConnectionStore.setState({ autonomyLevel: "supervised" });
  vi.stubGlobal("fetch", fakeDaemon);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openReject() {
  render(<ArtifactStatusActions artifact={artifact()} />);
  await userEvent.type(screen.getByRole("textbox"), "keep config explicit");
  await userEvent.click(screen.getByRole("button", { name: /^reject$/i }));
}

describe("#866 slice 2 — other names at the reject step", () => {
  it("splits on commas and new lines, dropping blanks", () => {
    expect(splitRejectAliases(" config singleton,\nshared settings object\n\n , ")).toEqual(["config singleton", "shared settings object"]);
    expect(splitRejectAliases("")).toEqual([]);
  });

  it("is collapsed by default; names typed there ride along on the reject as `aliases`", async () => {
    await openReject();
    const details = screen.getByTestId("reject-aliases") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    expect(details.open).toBe(true);
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "config singleton, shared settings object");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).toMatchObject({ status: "rejected", aliases: ["config singleton", "shared settings object"] });
  });

  it("an empty field sends no `aliases` at all", async () => {
    await openReject();
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() => expect(statusBodies()).toHaveLength(1));
    expect(statusBodies()[0]).not.toHaveProperty("aliases");
  });

  it("a reject that landed without its names says so", async () => {
    statusReply = { status: "updated", artifactId: "art_x", aliasesNotSaved: "The stance changed while the reject was saving." };
    await openReject();
    await userEvent.click(screen.getByText("Other names for this? (optional)"));
    await userEvent.type(screen.getByLabelText(/other words you or the agent might use/i), "config singleton");
    await userEvent.click(screen.getByRole("button", { name: "Reject & remember" }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.title === "Other names not saved")).toBe(true),
    );
  });
});
