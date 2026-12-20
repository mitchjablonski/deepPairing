import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

class FakeNotification {
  static permission = "default";
  static asked = 0;
  static requestPermission() { FakeNotification.asked++; return Promise.resolve("denied"); }
}

describe("askToNotifyOnFirstAction", () => {
  let ask: () => void;
  beforeEach(async () => {
    FakeNotification.permission = "default";
    FakeNotification.asked = 0;
    vi.stubGlobal("Notification", FakeNotification);
    vi.resetModules();
    ({ askToNotifyOnFirstAction: ask } = await import("../askToNotify"));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits for your first click or key press, and asks once however often it reconnects", () => {
    ask();
    ask();
    expect(FakeNotification.asked).toBe(0);
    document.body.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    expect(FakeNotification.asked).toBe(1);
  });

  it("never asks once you've answered", () => {
    FakeNotification.permission = "denied";
    ask();
    document.body.click();
    expect(FakeNotification.asked).toBe(0);
  });
});
