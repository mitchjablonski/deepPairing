import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { useConnectionStore } from "../../stores/connection";
import { SharedSessionBanner } from "../SharedSessionBanner";

const session = (sessionId: string, sharedByAgents?: true) =>
  ({ sessionId, title: sessionId, project: "p", artifactCount: 1, ...(sharedByAgents ? { sharedByAgents } : {}) });
const initial = useConnectionStore.getState();
afterEach(() => useConnectionStore.setState(initial, true));

it("shows only for the session on screen", () => {
  useConnectionStore.setState({ sessionId: "s1", activeSessions: [session("s1"), session("s2", true)] });
  render(<SharedSessionBanner />);
  expect(screen.queryByRole("status")).toBeNull();
  act(() => useConnectionStore.setState({ sessionId: "s2" }));
  expect(screen.getByRole("status")).toHaveTextContent("Two agents are working in this session");
});

it("stays dismissed for that session, but not for another", async () => {
  useConnectionStore.setState({ sessionId: "s1", activeSessions: [session("s1", true), session("s2", true)] });
  render(<SharedSessionBanner />);
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("status")).toBeNull();
  act(() => useConnectionStore.setState({ activeSessions: [session("s1", true), session("s2", true)] }));
  expect(screen.queryByRole("status")).toBeNull();
  act(() => useConnectionStore.setState({ sessionId: "s2" }));
  expect(screen.getByRole("status")).toBeInTheDocument();
});
